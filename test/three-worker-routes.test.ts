import request from 'supertest';
import { ObjectId } from 'mongodb';
import { afterEach, describe, expect, it } from 'vitest';
import { signRequest } from '../src/three/sign.js';
import { cancel } from '../src/three/store.js';
import { THREE_CFG, makePng, register, startEnv, type TestEnv } from './helpers.js';

const PHOTO = makePng(300, 600, [120, 90, 70]);
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(60, 3)]);
const TOKEN = THREE_CFG.workerToken;

let env: TestEnv;
afterEach(async () => env?.close());

const raw = (res: import('superagent').Response, cb: (err: Error | null, body: Buffer) => void) => {
  const c: Buffer[] = [];
  res.on('data', (d: Buffer) => c.push(d));
  res.on('end', () => cb(null, Buffer.concat(c)));
};

function signedGet(path: string, token = TOKEN) {
  return request(env.app).get(path).set('Authorization', signRequest(token, 'GET', path, Buffer.alloc(0))).buffer(true).parse(raw);
}

function signedPost(path: string, body: unknown, token = TOKEN) {
  const data = Buffer.from(JSON.stringify(body));
  return request(env.app).post(path).set('Content-Type', 'application/json').set('Authorization', signRequest(token, 'POST', path, data)).send(data.toString());
}

async function avatar() {
  const me = await register(env);
  const res = await request(env.app).post('/v1/3d/avatars').set(me.auth).attach('photo', PHOTO, { filename: 'me.png', contentType: 'image/png' });
  return res.body as { id: string; key: string };
}

const result = (glb = GLB) => ({ meta: { heightCm: 170 }, gpuSeconds: 42, files: [{ name: 'full', mime: 'model/gltf-binary', b64: glb.toString('base64') }] });
const assetCount = async (id: string) => env.db.db.collection('assets3d.files').countDocuments({ 'metadata.jobId': new ObjectId(id) });

describe('worker callbacks', () => {
  it('refuse anything not signed with the worker token', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    const path = `/v1/worker/jobs/${a.id}`;
    expect((await request(env.app).get(path)).status).toBe(401);
    expect((await signedGet(path, 'z'.repeat(32))).status).toBe(401);
    const stale = signRequest(TOKEN, 'GET', path, Buffer.alloc(0), Math.floor(Date.now() / 1000) - 400);
    expect((await request(env.app).get(path).set('Authorization', stale)).status).toBe(401);
    // A signature for another path doesn't open this one.
    expect((await request(env.app).get(path).set('Authorization', signRequest(TOKEN, 'GET', '/v1/worker/jobs/x', Buffer.alloc(0)))).status).toBe(401);
  });

  it('refuse big bodies on small callbacks, and unsigned uploads before reading them', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    const big = { stage: 'x', progress: 1, timings: Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`t${i}`, i])) };
    expect((await signedPost(`/v1/worker/jobs/${a.id}/progress`, big)).status).toBe(413);
    const junk = Buffer.alloc(2 * 1024 * 1024, 65);
    const res = await request(env.app).post(`/v1/worker/jobs/${a.id}/result`).set('Content-Type', 'application/json').send(junk.toString());
    expect(res.status).toBe(401);
  });

  it('describe the job and hand over its photo', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    const job = await signedGet(`/v1/worker/jobs/${a.id}`);
    expect(job.status).toBe(200);
    expect(JSON.parse((job.body as Buffer).toString())).toEqual({ kind: 'avatar', params: {}, inputs: [{ name: 'photo', mime: 'image/png' }] });
    const photo = await signedGet(`/v1/worker/jobs/${a.id}/inputs/photo`);
    expect(photo.status).toBe(200);
    expect((photo.body as Buffer).equals(PHOTO)).toBe(true);
  });

  it('take progress, then the result, which the shopper can then fetch', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    expect((await signedPost(`/v1/worker/jobs/${a.id}/progress`, { stage: 'Building your shape', progress: 40 })).status).toBe(200);
    expect((await request(env.app).get(`/v1/3d/jobs/${a.id}`).set('X-Job-Key', a.key)).body).toMatchObject({ status: 'running', stage: 'Building your shape', progress: 40 });
    const done = await signedPost(`/v1/worker/jobs/${a.id}/result`, result());
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ result: 'ok' });
    const v = (await request(env.app).get(`/v1/3d/jobs/${a.id}`).set('X-Job-Key', a.key)).body;
    expect(v).toMatchObject({ status: 'done', progress: 100, meta: { heightCm: 170 } });
    expect(v.files.full).toContain(`/v1/3d/assets/${a.id}/full`);
  });

  it('ignore the same result sent twice', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    await signedPost(`/v1/worker/jobs/${a.id}/result`, result());
    const again = await signedPost(`/v1/worker/jobs/${a.id}/result`, result());
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ result: 'duplicate' });
    expect(await assetCount(a.id)).toBe(1);
  });

  it('turn away a result for a removed avatar and store nothing', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    await cancel(env.db, new ObjectId(a.id));
    expect((await signedPost(`/v1/worker/jobs/${a.id}/result`, result())).status).toBe(410);
    expect((await signedPost(`/v1/worker/jobs/${a.id}/progress`, { stage: 'x', progress: 50 })).status).toBe(410);
    expect(await assetCount(a.id)).toBe(0);
  });

  it('refuse a result file that is not a GLB', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    const res = await signedPost(`/v1/worker/jobs/${a.id}/result`, result(Buffer.from('<html>nope</html>')));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_result');
    expect((await env.db.jobs3d.findOne({ _id: new ObjectId(a.id) }))?.status).toBe('queued');
  });

  it('record a failure and give back the day’s allowance', async () => {
    env = await startEnv({ three: true });
    const a = await avatar();
    const today = new Date().toISOString().slice(0, 10);
    expect((await env.db.aiUsage.findOne({ _id: `${today}:avatar` }))?.used).toBe(1);
    expect((await signedPost(`/v1/worker/jobs/${a.id}/fail`, { code: 'pipeline_error', message: '3D generation failed.', gpuSeconds: 3 })).status).toBe(200);
    expect((await request(env.app).get(`/v1/3d/jobs/${a.id}`).set('X-Job-Key', a.key)).body).toMatchObject({ status: 'failed', error: { code: 'pipeline_error' } });
    expect((await env.db.aiUsage.findOne({ _id: `${today}:avatar` }))?.used).toBe(0);
  });
});
