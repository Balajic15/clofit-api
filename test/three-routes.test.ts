import request from 'supertest';
import { ObjectId } from 'mongodb';
import { afterEach, describe, expect, it } from 'vitest';
import { addGpu } from '../src/three/budget.js';
import { finish } from '../src/three/store.js';
import { addRackItem, makePng, makeShop, register, startEnv, type TestEnv } from './helpers.js';

const PHOTO = makePng(300, 600, [120, 90, 70]);
const BACK = makePng(200, 300, [10, 10, 200]);
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(60, 2)]);
const RATE = { usdPerSecond: 0.000222 };

let env: TestEnv;
afterEach(async () => env?.close());

const postAvatar = (auth: Record<string, string>, photo = PHOTO) =>
  request(env.app).post('/v1/3d/avatars').set(auth).attach('photo', photo, { filename: 'me.png', contentType: 'image/png' });

async function doneAvatar(auth: Record<string, string>) {
  const res = await postAvatar(auth);
  await finish(env.db, new ObjectId(res.body.id as string), [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], {}, 1, new Date(), RATE);
  return res.body as { id: string; key: string };
}

async function shopItemWithModel() {
  const { owner } = await makeShop(env);
  const item = await addRackItem(env, owner.auth, {}, makePng(200, 300, [200, 0, 0]));
  const g = await request(env.app).post(`/v1/3d/garments/${item.id}`).set(owner.auth);
  await finish(env.db, new ObjectId(g.body.id as string), [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], {}, 1, new Date(), RATE);
  return { owner, item, garmentJob: g.body as { id: string } };
}

describe('3D off', () => {
  it('says so and leaves the rest of the API alone', async () => {
    env = await startEnv();
    const me = await register(env);
    expect((await request(env.app).get('/v1/3d/status')).body).toEqual({ available: false, reason: 'off' });
    const res = await postAvatar(me.auth);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('three_d_unavailable');
    expect((await request(env.app).get('/health')).status).toBe(200);
  });
});

describe('avatars', () => {
  it('starts one job per photo, however many times it is sent', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    const first = await postAvatar(me.auth);
    const again = await postAvatar(me.auth);
    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(first.body).toMatchObject({ kind: 'avatar', status: 'queued' });
    expect(first.body.key).toHaveLength(32);
    expect(env.three!.queue.added).toEqual([{ kind: 'avatar', jobId: first.body.id }]);
  });

  it('still takes the photo when Redis is down (the dispatcher re-adds the job later)', async () => {
    env = await startEnv({ three: true });
    env.three!.queue.add = async () => {
      throw new Error('Redis did not answer in time');
    };
    const me = await register(env);
    const res = await postAvatar(me.auth);
    expect(res.status).toBe(202);
    expect((await env.db.jobs3d.findOne({ _id: new ObjectId(res.body.id as string) }))?.status).toBe('queued');
  });

  it('needs a login and a real picture', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    expect((await request(env.app).post('/v1/3d/avatars').attach('photo', PHOTO, 'me.png')).status).toBe(401);
    const bad = await postAvatar(me.auth, Buffer.from('not a picture at all'));
    expect(bad.status).toBe(415);
    const tall = await request(env.app).post('/v1/3d/avatars').set(me.auth).field('heightCm', '400').attach('photo', PHOTO, 'me.png');
    expect(tall.status).toBe(400);
  });

  it('stops new avatars once the month’s GPU budget is used', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    await addGpu(env.db, 200_000, 0.000222, new Date());
    expect((await postAvatar(me.auth)).status).toBe(503);
    expect((await request(env.app).get('/v1/3d/status')).body).toEqual({ available: false, reason: 'budget' });
  });

  it('stops new avatars once today’s free GPU allowance is used, but still takes garment models', async () => {
    env = await startEnv({ three: true });
    env.three!.cfg.dailyGpuSeconds = 270;
    const me = await register(env);
    await addGpu(env.db, 300, 0, new Date());
    expect((await postAvatar(me.auth)).status).toBe(503);
    expect((await request(env.app).get('/v1/3d/status')).body).toEqual({ available: false, reason: 'daily_limit' });
    const { owner } = await makeShop(env);
    const item = await addRackItem(env, owner.auth, {}, makePng(200, 300, [0, 0, 200]));
    expect((await request(env.app).post(`/v1/3d/garments/${item.id}`).set(owner.auth)).status).toBe(202);
  });

  it('hides a job from anyone without its key', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    const other = await register(env);
    const mine = (await postAvatar(me.auth)).body;
    const theirs = (await postAvatar(other.auth, makePng(300, 600, [1, 2, 3]))).body;
    expect((await request(env.app).get(`/v1/3d/jobs/${mine.id}`).set('X-Job-Key', mine.key)).status).toBe(200);
    expect((await request(env.app).get(`/v1/3d/jobs/${mine.id}`)).status).toBe(404);
    expect((await request(env.app).get(`/v1/3d/jobs/${mine.id}`).set('X-Job-Key', 'x'.repeat(32))).status).toBe(404);
    expect((await request(env.app).get(`/v1/3d/jobs/${mine.id}`).set('X-Job-Key', theirs.key)).status).toBe(404);
    expect((await request(env.app).get(`/v1/3d/jobs/${new ObjectId()}`).set('X-Job-Key', mine.key)).status).toBe(404);
  });

  it('removing the avatar cancels it', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    const a = (await postAvatar(me.auth)).body;
    expect((await request(env.app).delete(`/v1/3d/avatars/${a.id}`).set('X-Job-Key', a.key)).status).toBe(204);
    expect((await request(env.app).get(`/v1/3d/jobs/${a.id}`).set('X-Job-Key', a.key)).body.status).toBe('cancelled');
  });

  it('serves a finished avatar’s model only with its key', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    const a = await doneAvatar(me.auth);
    const v = (await request(env.app).get(`/v1/3d/jobs/${a.id}`).set('X-Job-Key', a.key)).body;
    expect(v.files.full).toBe(`/v1/3d/assets/${a.id}/full?k=${a.key}`);
    const glb = await request(env.app).get(v.files.full).buffer(true).parse((res, cb) => {
      const c: Buffer[] = [];
      res.on('data', (d: Buffer) => c.push(d));
      res.on('end', () => cb(null, Buffer.concat(c)));
    });
    expect(glb.status).toBe(200);
    expect(glb.headers['content-type']).toBe('model/gltf-binary');
    expect((glb.body as Buffer).subarray(0, 4).toString()).toBe('glTF');
    expect((await request(env.app).get(`/v1/3d/assets/${a.id}/full`)).status).toBe(404);
  });
});

describe('garment models', () => {
  it('only the shop that owns the item can start one, with optional back and side photos', async () => {
    env = await startEnv({ three: true });
    const { owner } = await makeShop(env);
    const shopper = await register(env);
    const item = await addRackItem(env, owner.auth, {}, makePng(200, 300, [200, 0, 0]));
    expect((await request(env.app).post(`/v1/3d/garments/${item.id}`).set(shopper.auth)).status).toBe(403);

    const front = await request(env.app).post(`/v1/3d/garments/${item.id}`).set(owner.auth);
    expect(front.status).toBe(202);
    const job1 = await env.db.jobs3d.findOne({ _id: new ObjectId(front.body.id as string) });
    expect(job1?.inputs.map((i) => i.name)).toEqual(['front']);

    const withBack = await request(env.app).post(`/v1/3d/garments/${item.id}`).set(owner.auth).attach('back', BACK, 'back.png');
    expect(withBack.status).toBe(202);
    const job2 = await env.db.jobs3d.findOne({ _id: new ObjectId(withBack.body.id as string) });
    expect(job2?.inputs.map((i) => i.name)).toEqual(['front', 'back']);
    expect(withBack.body.id).not.toBe(front.body.id);

    // The item now points at its newest model, and anyone who can see the item can read it.
    const latest = await request(env.app).get(`/v1/3d/garments/${item.id}`).set(owner.auth);
    expect(latest.body.id).toBe(withBack.body.id);
  });

  it('needs the cut-out photo of the item first', async () => {
    env = await startEnv({ three: true });
    const { owner } = await makeShop(env);
    const item = await addRackItem(env, owner.auth);
    const res = await request(env.app).post(`/v1/3d/garments/${item.id}`).set(owner.auth);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_photo');
  });
});

describe('fits', () => {
  it('waits for a finished avatar', async () => {
    env = await startEnv({ three: true });
    const { item } = await shopItemWithModel();
    const me = await register(env);
    const a = (await postAvatar(me.auth)).body;
    const res = await request(env.app).post('/v1/3d/fits').set(me.auth).send({ avatarId: a.id, avatarKey: a.key, garmentId: item.id, size: 'M' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('avatar_not_ready');
  });

  it('fits a garment to the shopper’s avatar once per size', async () => {
    env = await startEnv({ three: true });
    const { item } = await shopItemWithModel();
    const me = await register(env);
    const a = await doneAvatar(me.auth);
    const body = { avatarId: a.id, avatarKey: a.key, garmentId: item.id, size: 'M' };
    const first = await request(env.app).post('/v1/3d/fits').set(me.auth).send(body);
    const again = await request(env.app).post('/v1/3d/fits').set(me.auth).send(body);
    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect((await request(env.app).post('/v1/3d/fits').set(me.auth).send({ ...body, size: 'XXL' })).status).toBe(400);
    // Someone else can't fit clothes to this avatar.
    const other = await register(env);
    expect((await request(env.app).post('/v1/3d/fits').set(other.auth).send(body)).status).toBe(404);
  });
});

describe('warm-up', () => {
  it('wakes the worker without waiting for it', async () => {
    env = await startEnv({ three: true });
    const me = await register(env);
    expect((await request(env.app).post('/v1/3d/warm').set(me.auth)).status).toBe(202);
    expect(env.three!.worker.warms).toBe(1);
  });
});
