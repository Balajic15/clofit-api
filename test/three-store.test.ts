import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDb, type Db } from '../src/db.js';
import { addGpu, month, overBudget } from '../src/three/budget.js';
import {
  AVATAR_KEEP_MS,
  avatarKey,
  cancel,
  clearStale,
  createOrReuse,
  dispatched,
  fail,
  finish,
  fitKey,
  garmentKey,
  jobKey3d,
  keyMatches3d,
  progress,
  sweep,
  touch,
  view,
  type NewJob3d,
} from '../src/three/store.js';

const RATE = { usdPerSecond: 0.000222 };
const T0 = new Date('2026-12-22T10:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(60, 1)]);
const PHOTO = { name: 'photo', data: Buffer.from('a photo'), mime: 'image/png' };

let mongo: MongoMemoryServer;
let db: Db;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  db = await connectDb(mongo.getUri(), 'test');
});
afterAll(async () => {
  await db.client.close();
  await mongo.stop();
});
beforeEach(async () => {
  await db.jobs3d.deleteMany({});
  await db.gpuUsage.deleteMany({});
  await db.aiUsage.deleteMany({});
  await db.db.collection('assets3d.files').deleteMany({});
  await db.db.collection('assets3d.chunks').deleteMany({});
});

const user = new ObjectId();
const avatarJob = (key = avatarKey(user, 'sha1')): NewJob3d => ({ kind: 'avatar', cacheKey: key, userId: user, params: { heightCm: 170 }, budgetDay: '2026-12-22' });
const filesOf = async (jobId: ObjectId) => db.db.collection('assets3d.files').countDocuments({ 'metadata.jobId': jobId });

describe('3D job keys', () => {
  it('builds cache keys from what makes the work the same', () => {
    const g = new ObjectId();
    expect(avatarKey(user, 'abc')).toBe(`avatar:${user}:abc`);
    expect(garmentKey(g, 'def')).toBe(`garment:${g}:def`);
    expect(fitKey(user, g, 'M')).toBe(`fit:${user}:${g}:M`);
  });

  it('gives each job its own key for the browser', () => {
    const a = new ObjectId();
    const k = jobKey3d('s'.repeat(40), a);
    expect(k).toHaveLength(32);
    expect(keyMatches3d('s'.repeat(40), a, k)).toBe(true);
    expect(keyMatches3d('s'.repeat(40), new ObjectId(), k)).toBe(false);
    expect(keyMatches3d('s'.repeat(40), a, undefined)).toBe(false);
  });
});

describe('createOrReuse', () => {
  it('returns the same job for the same work, storing the photo once', async () => {
    const first = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    const again = await createOrReuse(db, avatarJob(), [PHOTO], later(60_000));
    expect(first.reused).toBe(false);
    expect(again.reused).toBe(true);
    expect(again.job._id.equals(first.job._id)).toBe(true);
    expect(await db.jobs3d.countDocuments()).toBe(1);
    expect(await filesOf(first.job._id)).toBe(1);
    expect(first.job).toMatchObject({ status: 'queued', progress: 0, attempts: 0, gpuSeconds: 0 });
    // A reused avatar lives 2 hours from its last use.
    expect(again.job.expireAt?.getTime()).toBe(later(60_000).getTime() + AVATAR_KEEP_MS);
  });

  it('starts afresh after a failure, dropping the old files', async () => {
    const first = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    await fail(db, first.job._id, { code: 'pipeline_error', message: 'x' }, 0, T0, RATE);
    const again = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    expect(again.reused).toBe(false);
    expect(again.job._id.equals(first.job._id)).toBe(false);
    expect(await filesOf(first.job._id)).toBe(0);
    expect(await db.jobs3d.countDocuments()).toBe(1);
  });

  it('settles two requests racing for the same work on one job', async () => {
    const [a, b] = await Promise.all([createOrReuse(db, avatarJob(), [PHOTO], T0), createOrReuse(db, avatarJob(), [PHOTO], T0)]);
    expect(a.job._id.equals(b.job._id)).toBe(true);
    expect(await db.jobs3d.countDocuments()).toBe(1);
    expect(await db.db.collection('assets3d.files').countDocuments()).toBe(1);
  });

  it('never clears a live job when two requests race (only failed or cancelled ones)', async () => {
    const live = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    await clearStale(db, avatarJob().cacheKey);
    expect(await db.jobs3d.findOne({ _id: live.job._id })).not.toBeNull();
    expect(await filesOf(live.job._id)).toBe(1);
    await cancel(db, live.job._id);
    await clearStale(db, avatarJob().cacheKey);
    expect(await db.jobs3d.findOne({ _id: live.job._id })).toBeNull();
  });

  it('keeps garment models with no expiry', async () => {
    const g = await createOrReuse(db, { kind: 'garment3d', cacheKey: garmentKey(new ObjectId(), 'x'), params: {}, budgetDay: '2026-12-22' }, [], T0);
    expect(g.job.expireAt).toBeUndefined();
  });
});

describe('progress, finish and fail', () => {
  it('records progress and the finished files', async () => {
    const { job } = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    await dispatched(db, job._id, T0);
    expect(await progress(db, job._id, { stage: 'Building your shape', progress: 40, timings: { pose: 1.5 } }, later(1000))).toBe('ok');
    expect(await finish(db, job._id, [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], { stub: true }, 100, later(2000), RATE)).toBe('ok');
    const done = (await db.jobs3d.findOne({ _id: job._id }))!;
    expect(done).toMatchObject({ status: 'done', progress: 100, attempts: 1, gpuSeconds: 100, timings: { pose: 1.5 }, inputs: [] });
    expect(done.result?.files.map((f) => f.name)).toEqual(['full']);
    // The photo is gone once the avatar is made; only the result stays.
    expect(await filesOf(job._id)).toBe(1);
  });

  it('ignores a second result for a finished job', async () => {
    const { job } = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    const files = [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }];
    await finish(db, job._id, files, {}, 10, T0, RATE);
    expect(await finish(db, job._id, files, {}, 10, T0, RATE)).toBe('duplicate');
    expect(await filesOf(job._id)).toBe(1);
  });

  it('stores nothing for a job cancelled before its result came', async () => {
    const { job } = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    await cancel(db, job._id);
    expect(await finish(db, job._id, [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], {}, 10, T0, RATE)).toBe('gone');
    expect(await progress(db, job._id, { stage: 'x', progress: 50 }, T0)).toBe('gone');
    expect(await filesOf(job._id)).toBe(0);
  });

  it('gives the daily allowance back when a job fails', async () => {
    await db.aiUsage.insertOne({ _id: '2026-12-22:avatar', used: 1, expireAt: later(86_400_000) });
    const { job } = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    expect(await fail(db, job._id, { code: 'pipeline_error', message: 'x' }, 5, T0, RATE)).toBe('ok');
    expect(await fail(db, job._id, { code: 'pipeline_error', message: 'x' }, 5, T0, RATE)).toBe('duplicate');
    expect((await db.aiUsage.findOne({ _id: '2026-12-22:avatar' }))?.used).toBe(0);
    expect(await filesOf(job._id)).toBe(0);
  });
});

describe('cancel, touch and sweep', () => {
  it('cancelling an avatar cancels its fits', async () => {
    const a = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    const f = await createOrReuse(db, { kind: 'fit', cacheKey: fitKey(a.job._id, new ObjectId(), 'M'), avatarId: a.job._id, userId: user, params: {}, budgetDay: '2026-12-22' }, [], T0);
    await cancel(db, a.job._id);
    expect((await db.jobs3d.findOne({ _id: f.job._id }))?.status).toBe('cancelled');
  });

  it('touch pushes an avatar back to 2 hours from now', async () => {
    const { job } = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    await touch(db, job._id, later(3_600_000));
    expect((await db.jobs3d.findOne({ _id: job._id }))?.expireAt?.getTime()).toBe(later(3_600_000).getTime() + AVATAR_KEEP_MS);
  });

  it('sweeps avatars 2 hours after last use and keeps garment models', async () => {
    const a = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    const g = await createOrReuse(db, { kind: 'garment3d', cacheKey: garmentKey(new ObjectId(), 'x'), params: {}, budgetDay: '2026-12-22' }, [PHOTO], T0);
    expect(await sweep(db, later(AVATAR_KEEP_MS - 1000))).toBe(0);
    expect(await sweep(db, later(AVATAR_KEEP_MS + 1000))).toBe(1);
    expect(await db.jobs3d.findOne({ _id: a.job._id })).toBeNull();
    expect(await filesOf(a.job._id)).toBe(0);
    expect(await db.jobs3d.findOne({ _id: g.job._id })).not.toBeNull();
    expect(await filesOf(g.job._id)).toBe(1);
  });
});

describe('view', () => {
  it('shows status and file links, never keys, owners or file ids', async () => {
    const { job } = await createOrReuse(db, avatarJob(), [PHOTO], T0);
    await finish(db, job._id, [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], { heightCm: 170 }, 1, T0, RATE);
    const v = view((await db.jobs3d.findOne({ _id: job._id }))!, (f) => `/assets/${f.name}`);
    expect(v).toEqual({ id: job._id.toHexString(), kind: 'avatar', status: 'done', stage: 'Done', progress: 100, files: { full: '/assets/full' }, meta: { heightCm: 170 } });
    expect(JSON.stringify(v)).not.toMatch(/cacheKey|userId|fileId/);
  });
});

describe('GPU budget', () => {
  it('adds up GPU time per month against the cap', async () => {
    expect(month(T0)).toBe('2026-12');
    await addGpu(db, 1000, 0.000222, T0);
    await addGpu(db, 1000, 0.000222, T0);
    expect(await overBudget(db, 0.4, T0)).toBe(true);
    expect(await overBudget(db, 0.5, T0)).toBe(false);
    expect(await overBudget(db, 0.4, new Date('2027-01-01T00:00:00Z'))).toBe(false);
    expect(await overBudget(db, 0, T0)).toBe(true);
  });
});
