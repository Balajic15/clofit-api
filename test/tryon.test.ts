import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isNoQuota } from '../src/agent/gemini.js';
import { AiUnavailableError } from '../src/agent/model.js';
import { DailyBudget, dressPrompt } from '../src/tryon/tryon.js';
import { addGarment, addRackItem, makePng, makeShop, register, startEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startEnv({ tryOnDailyLimit: 6 });
}, 120_000);
afterAll(async () => env?.close());

const person = makePng(40, 80, [200, 160, 140]);
const dress = (fields: Record<string, string>, opts: { reference?: Buffer; auth?: Record<string, string> } = {}) => {
  let q = request(env.app).post('/tryon/dress');
  if (opts.auth) q = q.set(opts.auth);
  for (const [k, v] of Object.entries(fields)) q = q.field(k, v);
  q = q.attach('person', person, { filename: 'me.png', contentType: 'image/png' });
  if (opts.reference) q = q.attach('reference', opts.reference, { filename: 'front.png', contentType: 'image/png' });
  return q;
};

describe('realistic try-on', () => {
  it("a shopper with the shop's code gets their photo back dressed; nothing else gets in", async () => {
    const { owner, shop } = await makeShop(env, 'Try Shop');
    const photo = makePng(30, 50, [250, 250, 250]);
    const item = await addRackItem(env, owner.auth, { name: 'White kurta' }, photo);
    expect(item.hasPhoto).toBe(true);
    // The shop's visitors can fetch the whole-garment picture through the rack; strangers cannot.
    const rack = await request(env.app).get(`/rack/${shop.qrToken}`);
    const photoUrl = rack.body.items[0].photoUrl as string;
    const got = await request(env.app).get(photoUrl).buffer(true);
    expect(got.status).toBe(200);
    expect(Buffer.from(got.body).equals(photo)).toBe(true);
    expect((await request(env.app).get(photoUrl.split('?')[0]!)).status).toBe(404);
    env.model.dressCalls = [];

    const ok = await dress({ garmentId: item.id, token: shop.qrToken, view: 'back' }, { reference: makePng(4, 4) });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/image\/png/);
    expect(ok.headers['cache-control']).toBe('no-store');
    const call = env.model.dressCalls[0]!;
    expect(call.garment.data.equals(photo)).toBe(true); // the whole-garment picture, not the fabric sample
    expect(call.reference).toBeDefined();
    expect(call.prompt).toMatch(/back to the camera/);

    // No code, the wrong code, or a made-up item: not found.
    expect((await dress({ garmentId: item.id })).status).toBe(404);
    const other = await makeShop(env, 'Other');
    expect((await dress({ garmentId: item.id, token: other.shop.qrToken })).status).toBe(404);
    expect((await dress({ garmentId: '0123456789abcdef01234567', token: shop.qrToken })).status).toBe(404);
    // Not a picture.
    const bad = await request(env.app).post('/tryon/dress').field('garmentId', item.id).field('token', shop.qrToken).attach('person', Buffer.from('hello'), { filename: 'a.png' });
    expect(bad.status).toBe(415);
  });

  it('own items work for their owner, using the fabric sample when there is no garment picture', async () => {
    const u = await register(env);
    const item = await addGarment(env, u.auth);
    expect(item.hasPhoto).toBe(false);
    env.model.dressCalls = [];
    expect((await dress({ garmentId: item.id }, { auth: u.auth })).status).toBe(200);
    expect(env.model.dressCalls[0]!.prompt).toMatch(/sample of the garment's fabric/);
    const stranger = await register(env);
    expect((await dress({ garmentId: item.id }, { auth: stranger.auth })).status).toBe(404);

    // A garment picture can be added later.
    const put = await request(env.app).put(`/garments/${item.id}/photo`).set(u.auth).attach('photo', makePng(10, 20), { filename: 'p.png', contentType: 'image/png' });
    expect(put.status).toBe(200);
    expect(put.body.hasPhoto).toBe(true);
  });

  it('says plainly when the image AI is not switched on, and when a view fails', async () => {
    const u = await register(env);
    const item = await addGarment(env, u.auth);
    env.model.dressReply = new AiUnavailableError('no billing');
    const off = await dress({ garmentId: item.id }, { auth: u.auth });
    expect(off.status).toBe(503);
    expect(off.body.error).toBe('tryon_off');
    env.model.dressReply = new Error('boom');
    const failed = await dress({ garmentId: item.id }, { auth: u.auth });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toBe('tryon_failed');
    env.model.dressReply = { mime: 'image/png', data: Buffer.from('dressed') };
  });

  it('stops for the day at the daily limit, not counting failures', async () => {
    const u = await register(env);
    const item = await addGarment(env, u.auth);
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await dress({ garmentId: item.id }, { auth: u.auth })).status);
    // 6 a day in this test; the earlier tests used 3 successful ones.
    expect(codes.filter((c) => c === 200).length).toBeLessThanOrEqual(6);
    expect(codes.at(-1)).toBe(503);
  });
});

describe('try-on pieces', () => {
  it('asks for only the top, only the legs, or the whole outfit', () => {
    const base = { baseColor: '#ffffff', surface: 'pattern' as const, leg: 'straight' as const, confidence: 0.9, unsure: [] };
    expect(dressPrompt({ ...base, shape: 'kurta', sleeve: 'elbow', length: 'knee' }, 'front', { garmentIsPhoto: true, hasReference: false })).toMatch(/only their top/);
    expect(dressPrompt({ ...base, shape: 'trousers', sleeve: 'none', length: 'ankle' }, 'left', { garmentIsPhoto: true, hasReference: false })).toMatch(/only what they wear on their legs/);
    const d = dressPrompt({ ...base, shape: 'dress', sleeve: 'none', length: 'ankle' }, 'back', { garmentIsPhoto: true, hasReference: true });
    expect(d).toMatch(/outfit with this dress/);
    expect(d).toMatch(/third image/);
    expect(d).toMatch(/sides and back/);
  });

  it('the daily budget resets each day and can give back a failed try', () => {
    let now = new Date('2026-12-20T10:00:00Z');
    const b = new DailyBudget(2, () => now);
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
    b.giveBack();
    expect(b.take()).toBe(true);
    now = new Date('2026-12-21T00:01:00Z');
    expect(b.take()).toBe(true);
  });

  it('knows a key with no billing from a busy model', () => {
    expect(isNoQuota(new Error('You exceeded your current quota, please check your plan and billing details.'))).toBe(true);
    expect(isNoQuota(new Error('503 UNAVAILABLE: high demand'))).toBe(false);
  });
});
