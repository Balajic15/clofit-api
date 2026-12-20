import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { CONSENT, SPEC, addGarment, makePng, register, startEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startEnv();
}, 120_000);
afterAll(async () => env?.close());

describe('accounts', () => {
  it('refuses an account without the adult check or with an old consent version', async () => {
    const base = { email: 'kid@example.com', password: 'long enough pw', consentVersion: CONSENT };
    expect((await request(env.app).post('/auth/register').send(base)).status).toBe(400);
    expect((await request(env.app).post('/auth/register').send({ ...base, adult: true, consentVersion: 'old' })).status).toBe(409);
  });

  it('logs in with the right password only', async () => {
    const u = await register(env);
    expect((await request(env.app).post('/auth/login').send({ email: u.email, password: 'wrong password' })).status).toBe(401);
    const ok = await request(env.app).post('/auth/login').send({ email: u.email, password: 'long enough pw' });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTypeOf('string');
  });
});

describe('ownership', () => {
  it("user B gets 'not found' for user A's garment, fabric and look", async () => {
    const a = await register(env);
    const b = await register(env);
    const g = await addGarment(env, a.auth);
    const look = await request(env.app).post('/looks').set(a.auth).send({ name: 'Mine', garmentIds: [g.id] });
    expect(look.status).toBe(201);

    // A can see their own.
    expect((await request(env.app).get(g.fabricUrl).set(a.auth)).status).toBe(200);

    expect((await request(env.app).patch(`/garments/${g.id}`).set(b.auth).send({ name: 'Taken' })).status).toBe(404);
    expect((await request(env.app).delete(`/garments/${g.id}`).set(b.auth)).status).toBe(404);
    expect((await request(env.app).get(g.fabricUrl).set(b.auth)).status).toBe(404);
    expect((await request(env.app).get(g.fabricUrl)).status).toBe(404);
    expect((await request(env.app).delete(`/looks/${look.body.id}`).set(b.auth)).status).toBe(404);
    // B cannot put A's garment in a look of their own either.
    expect((await request(env.app).post('/looks').set(b.auth).send({ name: 'Theirs', garmentIds: [g.id] })).status).toBe(404);
    // And B's lists do not show it.
    expect((await request(env.app).get('/garments').set(b.auth)).body).toEqual([]);
    expect((await request(env.app).get('/looks').set(b.auth)).body).toEqual([]);
  });

  it('DELETE /me removes garments, fabrics, looks and chats', async () => {
    const a = await register(env);
    const g = await addGarment(env, a.auth);
    await request(env.app).post('/looks').set(a.auth).send({ name: 'Mine', garmentIds: [g.id] });
    const userId = new ObjectId(a.id);
    await env.db.chats.insertOne({ _id: new ObjectId(), userId, messages: [], updatedAt: new Date() });

    expect((await request(env.app).delete('/me').set(a.auth)).status).toBe(204);

    expect(await env.db.users.countDocuments({ _id: userId })).toBe(0);
    expect(await env.db.garments.countDocuments({ ownerId: userId })).toBe(0);
    expect(await env.db.looks.countDocuments({ userId })).toBe(0);
    expect(await env.db.chats.countDocuments({ userId })).toBe(0);
    expect(await env.db.fabrics.find({ 'metadata.ownerId': userId }).toArray()).toEqual([]);
    // The old token no longer works.
    expect((await request(env.app).get('/garments').set(a.auth)).status).toBe(401);
  });
});

describe('uploads', () => {
  it('refuses a file that is not a real image, whatever its name says', async () => {
    const a = await register(env);
    const fake = await request(env.app)
      .post('/garments')
      .set(a.auth)
      .field('data', JSON.stringify({ name: 'x', spec: SPEC }))
      .attach('fabric', Buffer.from('<script>alert(1)</script> not a picture'), { filename: 'fabric.png', contentType: 'image/png' });
    expect(fake.status).toBe(415);

    const cut = await request(env.app)
      .post('/garments/read')
      .set(a.auth)
      .attach('cutout', Buffer.from('GIF89a but not really'), { filename: 'cut.jpg', contentType: 'image/jpeg' });
    expect(cut.status).toBe(415);
    expect(env.model.jsonCalls).toBe(0);
  });

  it('refuses a fabric picture over 512 × 512', async () => {
    const a = await register(env);
    const big = await request(env.app)
      .post('/garments')
      .set(a.auth)
      .field('data', JSON.stringify({ name: 'x', spec: SPEC }))
      .attach('fabric', makePng(600, 10), { filename: 'f.png', contentType: 'image/png' });
    expect(big.status).toBe(413);
  });

  it('reads a cut-out without storing it', async () => {
    const a = await register(env);
    env.model.jsonReplies.push(JSON.stringify({ verdict: 'garment', ...SPEC }));
    const before = await env.db.fabrics.find({}).toArray();
    const res = await request(env.app).post('/garments/read').set(a.auth).attach('cutout', makePng(), { filename: 'c.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.spec.shape).toBe('kurta');
    expect(res.body.needsConfirmation).toBe(false);
    expect((await env.db.fabrics.find({}).toArray()).length).toBe(before.length);
    expect(res.body.couldNotRead).toBe(false);
  });

  it('tries again when the AI is busy, and says plainly when it still cannot read the picture', async () => {
    const a = await register(env);
    const busy = () => new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
    const go = () => request(env.app).post('/garments/read').set(a.auth).attach('cutout', makePng(), { filename: 'c.png', contentType: 'image/png' });

    env.model.jsonReplies.push(busy(), JSON.stringify({ verdict: 'garment', ...SPEC }));
    const second = await go();
    expect(second.body.spec.shape).toBe('kurta');
    expect(second.body.couldNotRead).toBe(false);

    env.model.jsonReplies.push(busy(), busy());
    const none = await go();
    expect(none.status).toBe(200);
    expect(none.body.couldNotRead).toBe(true);
    expect(none.body.needsConfirmation).toBe(true);
    expect(none.body.spec.unsure).toEqual(['shape', 'sleeve', 'length']);
  });
});
