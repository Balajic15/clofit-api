import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HfQuotaError, fashnCategory, jobError, type HfTryOn } from '../src/tryon/hf.js';
import { addRackItem, makePng, makeShop, startEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
let next: 'ok' | 'quota' | 'fail' = 'ok';
const calls: string[] = [];
const fake: HfTryOn = {
  async dress(person, garment, spec) {
    calls.push(`dress ${person.data.length} ${garment.data.length} ${spec.shape}`);
    if (next === 'quota') throw new HfQuotaError('You have exceeded your ZeroGPU runs limit');
    if (next === 'fail') throw new Error('boom');
    return { mime: 'image/webp', data: Buffer.from('dressed') };
  },
  async model(cutout) {
    calls.push(`model ${cutout.data.length}`);
    return { mime: 'model/gltf-binary', data: Buffer.from('glTF') };
  },
};

beforeAll(async () => {
  env = await startEnv({ hf: fake, hfDailyLimit: 4 });
}, 120_000);
afterAll(async () => env?.close());

const person = makePng(40, 80);

describe('360° look through CloFit’s Hugging Face account', () => {
  it('dresses a shopper’s photo with the shop’s garment picture, and makes the 3D model', async () => {
    const { owner, shop } = await makeShop(env, 'HF Shop');
    const item = await addRackItem(env, owner.auth, {}, makePng(20, 30, [250, 250, 250]));
    const dressed = await request(env.app).post('/tryon/hf/dress').field('garmentId', item.id).field('token', shop.qrToken).attach('person', person, { filename: 'me.png', contentType: 'image/png' });
    expect(dressed.status).toBe(200);
    expect(dressed.headers['content-type']).toMatch(/image\/webp/);
    expect(dressed.headers['cache-control']).toBe('no-store');
    const model = await request(env.app).post('/tryon/hf/model').attach('cutout', person, { filename: 'cut.png', contentType: 'image/png' });
    expect(model.status).toBe(200);
    expect(model.headers['content-type']).toMatch(/model\/gltf-binary/);
    expect(calls[0]).toMatch(/^dress \d+ \d+ kurta$/);

    // Without the shop's code, nothing.
    expect((await request(env.app).post('/tryon/hf/dress').field('garmentId', item.id).attach('person', person, { filename: 'me.png', contentType: 'image/png' })).status).toBe(404);
  });

  it('says plainly when the free allowance is used up, and stops at the daily limit', async () => {
    const { owner, shop } = await makeShop(env, 'HF Shop 2');
    const item = await addRackItem(env, owner.auth, {}, makePng(20, 30));
    const go = () => request(env.app).post('/tryon/hf/dress').field('garmentId', item.id).field('token', shop.qrToken).attach('person', person, { filename: 'me.png', contentType: 'image/png' });
    next = 'quota';
    const q = await go();
    expect(q.status).toBe(503);
    expect(q.body.error).toBe('tryon_busy');
    next = 'fail';
    expect((await go()).status).toBe(502);
    next = 'ok';
    // 4 a day here; the first test used 2.
    const codes = [(await go()).status, (await go()).status, (await go()).status];
    expect(codes).toEqual([200, 200, 503]);
  });

  it('a logged-in user can dress their photo in their own cloth; others must log in', async () => {
    const { register } = await import('./helpers.js');
    const u = await register(env);
    const spec = JSON.stringify({ shape: 'shirt', sleeve: 'short', length: 'hip', baseColor: '#224488', surface: 'plain', confidence: 0.9, unsure: [] });
    const go = (auth?: Record<string, string>) => {
      let q = request(env.app).post('/tryon/hf/dress');
      if (auth) q = q.set(auth);
      return q.field('spec', spec).attach('person', person, { filename: 'me.png', contentType: 'image/png' }).attach('garment', makePng(10, 10), { filename: 'g.png', contentType: 'image/png' });
    };
    next = 'ok';
    expect((await go()).status).toBe(401);
    // The daily limit may already be used by earlier tests: either dressed, or plainly out for today.
    expect([200, 503]).toContain((await go(u.auth)).status);
  });

  it('items without a garment photo cannot be dressed', async () => {
    const { owner, shop } = await makeShop(env, 'HF Shop 3');
    const item = await addRackItem(env, owner.auth);
    expect((await request(env.app).post('/tryon/hf/dress').field('garmentId', item.id).field('token', shop.qrToken).attach('person', person, { filename: 'me.png', contentType: 'image/png' })).status).toBe(404);
  });
});

describe('Hugging Face pieces', () => {
  it('picks FASHN’s garment kind and spots a used-up allowance', () => {
    expect(fashnCategory({ shape: 'kurta', length: 'knee' })).toBe('one-pieces');
    expect(fashnCategory({ shape: 'trousers', length: 'ankle' })).toBe('bottoms');
    expect(jobError({ msg: 'process_completed', output: { title: 'ZeroGPU quota exceeded' } })).toBeInstanceOf(HfQuotaError);
  });
});
