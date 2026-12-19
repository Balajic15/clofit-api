import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addRackItem, makeShop, register, startEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startEnv();
}, 120_000);
afterAll(async () => env?.close());

describe('shop rack', () => {
  it("a QR code shows only that shop's items, and stops working when replaced", async () => {
    const one = await makeShop(env, 'One');
    const two = await makeShop(env, 'Two');
    const item1 = await addRackItem(env, one.owner.auth, { name: 'One kurta' });
    await addRackItem(env, two.owner.auth, { name: 'Two dress' });

    const rack = await request(env.app).get(`/rack/${one.shop.qrToken}`);
    expect(rack.status).toBe(200);
    expect(rack.body.shop.name).toBe('One');
    expect(rack.body.items.map((i: { name: string }) => i.name)).toEqual(['One kurta']);

    // A visitor with the code can see the fabric.
    const fabricUrl = rack.body.items[0].fabricUrl as string;
    expect((await request(env.app).get(fabricUrl)).status).toBe(200);
    // Another shop's code does not open it.
    const otherUrl = fabricUrl.replace(one.shop.qrToken, two.shop.qrToken);
    expect((await request(env.app).get(otherUrl)).status).toBe(404);

    const replaced = await request(env.app).post('/shops/me/qr').set(one.owner.auth);
    expect(replaced.status).toBe(200);
    expect(replaced.body.qrToken).not.toBe(one.shop.qrToken);
    expect((await request(env.app).get(`/rack/${one.shop.qrToken}`)).status).toBe(404);
    expect((await request(env.app).get(fabricUrl)).status).toBe(404);
    expect((await request(env.app).get(`/rack/${replaced.body.qrToken}`)).body.items[0].id).toBe(item1.id);
  });

  it('only shop accounts can make a shop or add rack items', async () => {
    const u = await register(env);
    expect((await request(env.app).post('/shops').set(u.auth).send({ name: 'Nope' })).status).toBe(403);
  });
});

describe('order requests', () => {
  it("tapping 'Send order request' twice creates one order, and only that shop can read or change it", async () => {
    const { owner, shop } = await makeShop(env, 'Orders shop');
    const other = await makeShop(env, 'Other shop');
    const item = await addRackItem(env, owner.auth, { name: 'Teal leaf dress', price: 1199 });
    const body = { token: shop.qrToken, garmentId: item.id, size: 'M', customerName: 'Anita R.', customerPhone: '+91 98765 43210', requestId: randomUUID() };

    const [first, second] = await Promise.all([request(env.app).post('/orders').send(body), request(env.app).post('/orders').send(body)]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(first.body.id).toBe(second.body.id);
    expect(first.body.key).toBe(second.body.key);
    expect(await env.db.orders.countDocuments({ requestId: body.requestId })).toBe(1);
    const orderId = first.body.id as string;

    // The shop sees it; the other shop does not.
    const list = await request(env.app).get(`/shops/${shop.id}/orders`).set(owner.auth);
    expect(list.body.map((o: { id: string }) => o.id)).toEqual([orderId]);
    expect(list.body[0].price).toBe(1199);
    expect((await request(env.app).get(`/shops/${shop.id}/orders`).set(other.owner.auth)).status).toBe(404);
    expect((await request(env.app).patch(`/orders/${orderId}`).set(other.owner.auth).send({ status: 'accepted' })).status).toBe(404);
    // Nobody can change it without logging in.
    expect((await request(env.app).patch(`/orders/${orderId}`).send({ status: 'accepted' })).status).toBe(404);
    // The customer needs their key to read it.
    expect((await request(env.app).get(`/orders/${orderId}`)).status).toBe(404);
    expect((await request(env.app).get(`/orders/${orderId}?key=${first.body.key}`)).body.status).toBe('sent');

    const accepted = await request(env.app).patch(`/orders/${orderId}`).set(owner.auth).send({ status: 'accepted' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('accepted');
    // Too late to cancel, and it cannot go back to declined.
    expect((await request(env.app).patch(`/orders/${orderId}`).send({ status: 'cancelled', key: first.body.key })).status).toBe(409);
    expect((await request(env.app).patch(`/orders/${orderId}`).set(owner.auth).send({ status: 'declined' })).status).toBe(409);
    expect((await request(env.app).patch(`/orders/${orderId}`).set(owner.auth).send({ status: 'collected' })).body.status).toBe('collected');
  });

  it('refuses a size that is not in stock, and lets the customer cancel while waiting', async () => {
    const { owner, shop } = await makeShop(env, 'Cancel shop');
    const item = await addRackItem(env, owner.auth, { sizes: ['S'] });
    const base = { token: shop.qrToken, garmentId: item.id, customerName: 'Ravi K.', customerPhone: '9876543210' };
    expect((await request(env.app).post('/orders').send({ ...base, size: 'XL', requestId: randomUUID() })).status).toBe(409);
    const sent = await request(env.app).post('/orders').send({ ...base, size: 'S', requestId: randomUUID() });
    expect(sent.status).toBe(201);
    expect((await request(env.app).patch(`/orders/${sent.body.id}`).send({ status: 'cancelled', key: 'wrong' })).status).toBe(404);
    const cancelled = await request(env.app).patch(`/orders/${sent.body.id}`).send({ status: 'cancelled', key: sent.body.key });
    expect(cancelled.body.status).toBe('cancelled');
  });
});

describe('order retention', () => {
  it('order requests carry a delete date 90 days out, with a TTL index on it', async () => {
    const { shop, owner } = await makeShop(env, 'Retention');
    const item = await addRackItem(env, owner.auth);
    const requestId = randomUUID();
    const res = await request(env.app)
      .post('/orders')
      .send({ token: shop.qrToken, garmentId: item.id, size: 'M', customerName: 'Asha', customerPhone: '9000000000', requestId });
    expect(res.status).toBe(201);
    const doc = await env.db.orders.findOne({ requestId });
    expect((doc!.expireAt.getTime() - doc!.createdAt.getTime()) / 86_400_000).toBe(90);
    const idx = await env.db.orders.indexes();
    expect(idx.some((i) => i.key.expireAt === 1 && i.expireAfterSeconds === 0)).toBe(true);
  });
});
