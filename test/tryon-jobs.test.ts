import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { fakeModel } from '../src/ai/providers/fake.js';
import { ProviderError, type Img, type TryOnProvider } from '../src/ai/types.js';
import { JobWorker } from '../src/jobs/worker.js';
import { SPEC, addRackItem, makePng, makeShop, register, startEnv, type TestEnv } from './helpers.js';

const PERSON = makePng(300, 400, [10, 20, 30]);
const GARMENT = makePng(300, 400, [200, 0, 0]);
const DRESSED = makePng(320, 420, [0, 200, 0]);

let env: TestEnv;
const files = async () => (await env.db.tryonFiles.find({}).toArray()).length;
/** Reads any reply body as bytes. */
const bytes = (res: import('superagent').Response, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};
afterEach(async () => env?.close());

/** A try-on provider that answers from a script: a picture, or an error to throw. */
function scripted(...replies: (Img | Error)[]): TryOnProvider & { calls: number } {
  const p = {
    name: 'scripted',
    commercial: true,
    costPerCall: 0.075,
    calls: 0,
    async dress() {
      p.calls++;
      const r = replies.length > 1 ? replies.shift()! : replies[0]!;
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return p;
}
const ok = () => ({ mime: 'image/png', data: DRESSED });

async function shopItem() {
  const { owner, shop } = await makeShop(env);
  const item = await addRackItem(env, owner.auth, {}, GARMENT);
  return { owner, shop, item };
}

function start(fields: Record<string, string>, opts: { idem?: string; auth?: Record<string, string>; garment?: Buffer } = {}) {
  let q = request(env.app).post('/v1/tryon/jobs');
  if (opts.idem) q = q.set('Idempotency-Key', opts.idem);
  if (opts.auth) q = q.set(opts.auth);
  for (const [k, v] of Object.entries(fields)) q = q.field(k, v);
  if (opts.garment) q = q.attach('garment', opts.garment, { filename: 'g.png', contentType: 'image/png' });
  return q.attach('person', PERSON, { filename: 'me.png', contentType: 'image/png' });
}

async function waitFor(id: string, key: string, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await request(env.app).get(`/v1/tryon/jobs/${id}`).set('X-Job-Key', key);
    if (r.status !== 200 || ['done', 'failed'].includes(r.body.status) || Date.now() > end) return r;
    await new Promise((res) => setTimeout(res, 30));
  }
}

describe('try-on jobs', () => {
  it('dresses a shop item in the background; the photo is deleted once the job ends; the result is fetchable with the key', async () => {
    const dress = scripted(ok());
    env = await startEnv({ dress: [dress] });
    const { shop, item } = await shopItem();
    const created = await start({ garmentId: item.id, token: shop.qrToken });
    expect(created.status).toBe(202);
    expect(created.body).toMatchObject({ kind: 'dress', status: 'queued' });
    expect(created.body.key).toHaveLength(32);

    const done = await waitFor(created.body.id, created.body.key);
    expect(done.body).toMatchObject({ status: 'done', stage: 'done', result: { mime: 'image/png', provider: 'scripted' } });
    const pic = await request(env.app).get(done.body.result.url).set('X-Job-Key', created.body.key).buffer(true).parse(bytes);
    expect(pic.status).toBe(200);
    expect(pic.headers['cache-control']).toBe('no-store');
    expect(Buffer.from(pic.body).equals(DRESSED)).toBe(true);
    // Only the result is left in the job store: the shopper's photo is gone.
    expect(await env.db.tryonFiles.find({}).toArray()).toHaveLength(1);
  });

  it('hides jobs from anyone without the key, and refuses items without the shop’s code', async () => {
    env = await startEnv({ dress: [scripted(ok())] });
    const { shop, item } = await shopItem();
    expect((await start({ garmentId: item.id })).status).toBe(404);
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    expect((await request(env.app).get(`/v1/tryon/jobs/${c.body.id}`)).status).toBe(404);
    expect((await request(env.app).get(`/v1/tryon/jobs/${c.body.id}`).set('X-Job-Key', 'x'.repeat(32))).status).toBe(404);
    expect((await request(env.app).delete(`/v1/tryon/jobs/${c.body.id}`)).status).toBe(404);
  });

  it('own clothes need a login', async () => {
    env = await startEnv({ dress: [scripted(ok())] });
    expect((await start({ spec: JSON.stringify(SPEC) }, { garment: GARMENT })).status).toBe(401);
    const me = await register(env);
    const c = await start({ spec: JSON.stringify(SPEC) }, { garment: GARMENT, auth: me.auth });
    expect(c.status).toBe(202);
    expect((await waitFor(c.body.id, c.body.key)).body.status).toBe('done');
    // Saying what the garment is, is optional for your own clothes; a broken description is refused.
    const bare = await start({}, { garment: GARMENT, auth: me.auth });
    expect(bare.status).toBe(202);
    expect((await waitFor(bare.body.id, bare.body.key)).body.status).toBe('done');
    expect((await start({ spec: '{oops' }, { garment: GARMENT, auth: me.auth })).status).toBe(400);
  });

  it('a repeated tap with the same Idempotency-Key returns the same job and uses the allowance once', async () => {
    env = await startEnv({ dress: [scripted(ok())], aiDailyLimit: 5 });
    const { shop, item } = await shopItem();
    const idem = 'tap-0123456789abcdef';
    const a = await start({ garmentId: item.id, token: shop.qrToken }, { idem });
    const b = await start({ garmentId: item.id, token: shop.qrToken }, { idem });
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(b.body.key).toBe(a.body.key);
    expect(await env.db.tryonJobs.countDocuments()).toBe(1);
    expect((await env.db.aiUsage.findOne({}))!.used).toBe(1);
  });

  it('keeps a daily allowance shared through the database, and gives it back when a job fails', async () => {
    env = await startEnv({ dress: [scripted(new ProviderError('rejected', 'no pose', 'PoseError'), ok())], aiDailyLimit: 2 });
    const { shop, item } = await shopItem();
    const first = await start({ garmentId: item.id, token: shop.qrToken });
    expect((await waitFor(first.body.id, first.body.key)).body.status).toBe('failed'); // given back
    expect((await start({ garmentId: item.id, token: shop.qrToken })).status).toBe(202);
    expect((await start({ garmentId: item.id, token: shop.qrToken })).status).toBe(202);
    const over = await start({ garmentId: item.id, token: shop.qrToken });
    expect(over.status).toBe(503);
    expect(over.body.error).toBe('tryon_busy');
  });

  it('a refused photo fails at once with words for the shopper, without retrying', async () => {
    const dress = scripted(new ProviderError('rejected', 'no pose', 'PoseError'));
    env = await startEnv({ dress: [dress] });
    const { shop, item } = await shopItem();
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    const r = await waitFor(c.body.id, c.body.key);
    expect(r.body).toMatchObject({ status: 'failed', error: { code: 'photo_rejected' } });
    expect(r.body.error.message).toMatch(/head to below the knees/);
    expect(dress.calls).toBe(1);
    expect(await files()).toBe(0);
  });

  it('retries a provider outage and succeeds; gives up after three attempts', async () => {
    const flaky = scripted(new ProviderError('unavailable', 'down'), new ProviderError('unavailable', 'down'), ok());
    env = await startEnv({ dress: [flaky] });
    const { shop, item } = await shopItem();
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    expect((await waitFor(c.body.id, c.body.key)).body.status).toBe('done');
    expect(flaky.calls).toBe(3);
    await env.close();

    const dead = scripted(new ProviderError('unavailable', 'down'));
    env = await startEnv({ dress: [dead], worker: { pollMs: 20, backoffMs: [10, 10] } });
    const s2 = await shopItem();
    const d = await start({ garmentId: s2.item.id, token: s2.shop.qrToken });
    const r = await waitFor(d.body.id, d.body.key);
    expect(r.body).toMatchObject({ status: 'failed', error: { code: 'ai_unavailable' } });
    expect(dead.calls).toBe(3);
    expect((await env.db.aiUsage.findOne({}))!.used).toBe(0);
  });

  it('makes a 3D model only from a finished dressed picture, once per picture', async () => {
    env = await startEnv({ dress: [scripted(ok())], model: [fakeModel(5)] });
    const { shop, item } = await shopItem();
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    const model = (key = c.body.key) => request(env.app).post(`/v1/tryon/jobs/${c.body.id}/model`).set('X-Job-Key', key).attach('cutout', DRESSED, { filename: 'cut.png', contentType: 'image/png' });
    expect((await model('y'.repeat(32))).status).toBe(404);
    await waitFor(c.body.id, c.body.key);
    const m = await model();
    expect(m.status).toBe(202);
    expect(m.body.kind).toBe('model');
    expect((await model()).body.id).toBe(m.body.id); // same job again
    const done = await waitFor(m.body.id, m.body.key);
    expect(done.body.result.mime).toBe('model/gltf-binary');
    const glb = await request(env.app).get(done.body.result.url).set('X-Job-Key', m.body.key).buffer(true).parse(bytes);
    expect(Buffer.from(glb.body).toString('ascii', 0, 4)).toBe('glTF');
  });

  it('a failed 3D attempt can be tried again', async () => {
    let fail = true;
    const flakyModel = { name: 'm', commercial: false, costPerCall: 0, model: async (_c: Img, sig: AbortSignal) => {
      if (fail) throw new ProviderError('rejected', 'no person', 'pose');
      return fakeModel(1).model(_c, sig);
    } };
    env = await startEnv({ dress: [scripted(ok())], model: [flakyModel] });
    const { shop, item } = await shopItem();
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    await waitFor(c.body.id, c.body.key);
    const model = () => request(env.app).post(`/v1/tryon/jobs/${c.body.id}/model`).set('X-Job-Key', c.body.key).attach('cutout', DRESSED, { filename: 'cut.png', contentType: 'image/png' });
    const first = await model();
    expect((await waitFor(first.body.id, first.body.key)).body.status).toBe('failed');
    fail = false;
    const second = await model();
    expect(second.status).toBe(202);
    expect(second.body.id).not.toBe(first.body.id);
    expect((await waitFor(second.body.id, second.body.key)).body.status).toBe('done');
  });

  it('cancelling deletes the job and every picture at once', async () => {
    env = await startEnv({ dress: [scripted(ok())], worker: false });
    const { shop, item } = await shopItem();
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    expect(await files()).toBe(1);
    expect((await request(env.app).delete(`/v1/tryon/jobs/${c.body.id}`).set('X-Job-Key', c.body.key)).status).toBe(204);
    expect(await env.db.tryonJobs.countDocuments()).toBe(0);
    expect(await files()).toBe(0);
    expect((await env.db.aiUsage.findOne({}))!.used).toBe(0);
  });

  it('a job left running by a server that died is picked up again after its lease runs out', async () => {
    env = await startEnv({ dress: [scripted(ok())], worker: false });
    const { shop, item } = await shopItem();
    const c = await start({ garmentId: item.id, token: shop.qrToken });
    await env.db.tryonJobs.updateOne({ _id: new ObjectId(c.body.id) }, { $set: { status: 'running', workerId: 'dead-server', leaseUntil: new Date(Date.now() - 1_000), attempts: 1 } });
    const worker = new JobWorker(env.db, env.ai!, { pollMs: 20 });
    worker.start();
    try {
      const r = await waitFor(c.body.id, c.body.key);
      expect(r.body.status).toBe('done');
    } finally {
      await worker.stop();
    }
  });

  it('shop tablet jobs are deleted 90 s after the tablet last asked; old queued jobs are given up', async () => {
    env = await startEnv({ dress: [scripted(ok())], worker: false });
    const { shop, item } = await shopItem();
    const tablet = await start({ garmentId: item.id, token: shop.qrToken, tablet: '1' });
    const phone = await start({ garmentId: item.id, token: shop.qrToken });
    const later = (ms: number) => new JobWorker(env.db, env.ai!, { now: () => new Date(Date.now() + ms) });
    await later(91_000).sweep();
    expect(await env.db.tryonJobs.findOne({ _id: new ObjectId(tablet.body.id) })).toBeNull();
    expect((await env.db.tryonJobs.findOne({ _id: new ObjectId(phone.body.id) }))!.status).toBe('queued');
    await later(6 * 60_000).sweep();
    const given = await request(env.app).get(`/v1/tryon/jobs/${phone.body.id}`).set('X-Job-Key', phone.body.key);
    expect(given.body).toMatchObject({ status: 'failed', error: { code: 'ai_busy' } });
    expect(await files()).toBe(0);
  });

  it('says what is available, and refuses jobs when no provider is set up', async () => {
    env = await startEnv();
    expect((await request(env.app).get('/v1/tryon/status')).body).toEqual({ dress: false, model: false, providers: [] });
    const { shop, item } = await shopItem();
    const off = await start({ garmentId: item.id, token: shop.qrToken });
    expect(off.status).toBe(503);
    expect(off.body.error).toBe('tryon_off');
  });
});
