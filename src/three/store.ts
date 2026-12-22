/**
 * 3D jobs in MongoDB, and their files in the "assets3d" bucket. Every change of state is one atomic
 * update guarded by the state it starts from, so a late worker result, a cancel and a retry can arrive
 * in any order and the job still ends up right.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { ObjectId } from 'mongodb';
import type { Db } from '../db.js';
import { giveBack } from '../jobs/store.js';
import { addGpu } from './budget.js';
import type { FileRef, Job3dDoc, Job3dKind, Job3dStatus } from './types.js';

/** Avatars and fits are deleted this long after they were last used. */
export const AVATAR_KEEP_MS = 2 * 60 * 60_000;

export type NewJob3d = Pick<Job3dDoc, 'kind' | 'cacheKey' | 'params' | 'budgetDay'> &
  Partial<Pick<Job3dDoc, 'userId' | 'garmentId' | 'avatarId' | 'garmentJobId' | 'size'>>;
export interface FileIn {
  name: string;
  data: Buffer;
  mime: string;
}
interface Rate {
  usdPerSecond: number;
}

const LIVE: Job3dStatus[] = ['queued', 'running'];
const expires = (kind: Job3dKind) => kind === 'avatar' || kind === 'fit';

export const avatarKey = (userId: ObjectId, photoSha: string) => `avatar:${userId.toHexString()}:${photoSha}`;
export const garmentKey = (garmentId: ObjectId, photosSha: string) => `garment:${garmentId.toHexString()}:${photosSha}`;
export const fitKey = (avatarId: ObjectId, garmentJobId: ObjectId, size: string) => `fit:${avatarId.toHexString()}:${garmentJobId.toHexString()}:${size}`;

/** The secret that lets one browser follow one 3D job and fetch its files. Derived, never stored. */
export function jobKey3d(secret: string, id: ObjectId): string {
  return createHmac('sha256', secret).update(`3d-job:${id.toHexString()}`).digest('base64url').slice(0, 32);
}

export function keyMatches3d(secret: string, id: ObjectId, given: unknown): boolean {
  if (typeof given !== 'string' || given.length !== 32) return false;
  return timingSafeEqual(Buffer.from(jobKey3d(secret, id)), Buffer.from(given));
}

async function putAsset(db: Db, jobId: ObjectId, f: FileIn): Promise<FileRef> {
  const up = db.assets3d.openUploadStream(f.name, { metadata: { jobId, mime: f.mime } });
  await new Promise<void>((resolve, reject) => {
    Readable.from([f.data]).pipe(up).on('finish', () => resolve()).on('error', reject);
  });
  return { name: f.name, fileId: up.id as ObjectId, mime: f.mime, bytes: f.data.length };
}

export async function readAsset(db: Db, fileId: ObjectId): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  try {
    for await (const c of db.assets3d.openDownloadStream(fileId)) chunks.push(c as Buffer);
  } catch {
    return null;
  }
  return Buffer.concat(chunks);
}

async function dropRefs(db: Db, refs: FileRef[] | undefined): Promise<void> {
  for (const r of refs ?? []) {
    try {
      await db.assets3d.delete(r.fileId);
    } catch {
      // Already gone.
    }
  }
}

/** Every file of a job, including any a crashed request left behind. */
async function dropAllFiles(db: Db, jobId: ObjectId): Promise<void> {
  const ids = await db.db.collection('assets3d.files').find({ 'metadata.jobId': jobId }, { projection: { _id: 1 } }).toArray();
  await dropRefs(db, ids.map((d) => ({ name: '', fileId: d._id as ObjectId, mime: '', bytes: 0 })));
}

/**
 * The job for this work: the one already queued, running or done (inputs not stored again; an avatar or
 * fit gets another 2 hours), or a new one. A failed or cancelled job with the same key is replaced.
 */
export async function createOrReuse(db: Db, job: NewJob3d, inputs: FileIn[], now: Date): Promise<{ job: Job3dDoc; reused: boolean }> {
  const reuse = async (): Promise<Job3dDoc | null> => {
    const update = expires(job.kind) ? { $set: { expireAt: new Date(now.getTime() + AVATAR_KEEP_MS) } } : { $set: {} };
    return db.jobs3d.findOneAndUpdate({ cacheKey: job.cacheKey, status: { $in: [...LIVE, 'done'] } }, update, { returnDocument: 'after' });
  };
  const found = await reuse();
  if (found) return { job: found, reused: true };

  await clearStale(db, job.cacheKey);

  const _id = new ObjectId();
  const refs: FileRef[] = [];
  for (const f of inputs) refs.push(await putAsset(db, _id, f));
  const doc: Job3dDoc = {
    _id,
    ...job,
    status: 'queued',
    stage: 'Waiting',
    progress: 0,
    inputs: refs,
    attempts: 0,
    gpuSeconds: 0,
    timings: {},
    createdAt: now,
    updatedAt: now,
    lastProgressAt: now,
    ...(expires(job.kind) ? { expireAt: new Date(now.getTime() + AVATAR_KEEP_MS) } : {}),
  };
  try {
    await db.jobs3d.insertOne(doc);
    return { job: doc, reused: false };
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
    // Another request made the same job first: keep theirs, drop our copy of the photos.
    await dropRefs(db, refs);
    const winner = await reuse();
    if (!winner) throw e;
    return { job: winner, reused: true };
  }
}

/** Removes a failed or cancelled job with this key, and its files. A live job (another request's) is never touched. */
export async function clearStale(db: Db, cacheKey: string): Promise<void> {
  const stale = await db.jobs3d.findOneAndDelete({ cacheKey, status: { $in: ['failed', 'cancelled'] } });
  if (stale) await dropAllFiles(db, stale._id);
}

/**
 * The dispatcher is handing the job to the worker: one more attempt, the stall clock restarts, and this
 * dispatcher holds the job for leaseMs. False when another dispatcher holds it (the same job queued twice,
 * e.g. in its own queue and the standby), so the GPU runs it once.
 */
export async function dispatched(db: Db, id: ObjectId, now: Date, leaseMs = 5 * 60_000): Promise<boolean> {
  const r = await db.jobs3d.updateOne(
    { _id: id, status: { $in: LIVE }, $or: [{ dispatchUntil: { $exists: false } }, { dispatchUntil: { $lt: now } }] },
    { $inc: { attempts: 1 }, $set: { lastProgressAt: now, updatedAt: now, dispatchUntil: new Date(now.getTime() + leaseMs) } },
  );
  return r.modifiedCount === 1;
}

/** Keeps this dispatcher's hold on the job while it waits, or (leaseMs 0) lets it go for a retry. */
export async function holdDispatch(db: Db, id: ObjectId, now: Date, leaseMs: number): Promise<void> {
  await db.jobs3d.updateOne({ _id: id }, leaseMs > 0 ? { $set: { dispatchUntil: new Date(now.getTime() + leaseMs) } } : { $unset: { dispatchUntil: '' } });
}

function timingFields(timings: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(timings ?? {})) if (/^[A-Za-z0-9_-]{1,40}$/.test(k) && Number.isFinite(v)) out[`timings.${k}`] = v;
  return out;
}

export async function progress(db: Db, id: ObjectId, p: { stage: string; progress: number; timings?: Record<string, number> }, now: Date): Promise<'ok' | 'gone'> {
  const pct = Math.max(0, Math.min(99, Math.round(p.progress)));
  const res = await db.jobs3d.updateOne(
    { _id: id, status: { $in: LIVE } },
    { $set: { status: 'running', stage: p.stage.slice(0, 60), progress: pct, lastProgressAt: now, updatedAt: now, ...timingFields(p.timings) } },
  );
  return res.matchedCount ? 'ok' : 'gone';
}

async function ended(db: Db, id: ObjectId, as: Job3dStatus): Promise<'duplicate' | 'gone'> {
  const now = await db.jobs3d.findOne({ _id: id }, { projection: { status: 1 } });
  return now?.status === as ? 'duplicate' : 'gone';
}

export async function finish(db: Db, id: ObjectId, files: FileIn[], meta: Record<string, unknown>, gpuSeconds: number, now: Date, rate: Rate): Promise<'ok' | 'gone' | 'duplicate'> {
  const before = await db.jobs3d.findOne({ _id: id });
  if (!before || !LIVE.includes(before.status)) return ended(db, id, 'done');
  const refs: FileRef[] = [];
  for (const f of files) refs.push(await putAsset(db, id, f));
  const after = await db.jobs3d.findOneAndUpdate(
    { _id: id, status: { $in: LIVE } },
    {
      $set: { status: 'done', stage: 'Done', progress: 100, result: { files: refs, meta }, inputs: [], finishedAt: now, updatedAt: now, lastProgressAt: now },
      $inc: { gpuSeconds: Math.max(0, gpuSeconds) },
    },
    { returnDocument: 'before' },
  );
  if (!after) {
    // Cancelled or finished by someone else while the files were being stored.
    await dropRefs(db, refs);
    return ended(db, id, 'done');
  }
  await dropRefs(db, after.inputs);
  await addGpu(db, gpuSeconds, rate.usdPerSecond, now);
  return 'ok';
}

export async function fail(db: Db, id: ObjectId, error: { code: string; message: string }, gpuSeconds: number, now: Date, rate: Rate): Promise<'ok' | 'gone' | 'duplicate'> {
  const before = await db.jobs3d.findOneAndUpdate(
    { _id: id, status: { $in: LIVE } },
    { $set: { status: 'failed', stage: 'Failed', error, inputs: [], finishedAt: now, updatedAt: now }, $inc: { gpuSeconds: Math.max(0, gpuSeconds) } },
    { returnDocument: 'before' },
  );
  if (!before) return ended(db, id, 'failed');
  await dropRefs(db, before.inputs);
  await giveBack(db, before.kind, before.budgetDay);
  await addGpu(db, gpuSeconds, rate.usdPerSecond, now);
  return 'ok';
}

/** Stops a job and deletes its files now. Cancelling an avatar cancels every fit made for it. */
export async function cancel(db: Db, id: ObjectId): Promise<void> {
  const job = await db.jobs3d.findOneAndUpdate({ _id: id, status: { $ne: 'cancelled' } }, { $set: { status: 'cancelled', stage: 'Cancelled', inputs: [], updatedAt: new Date() }, $unset: { result: '' } });
  await dropAllFiles(db, id);
  if (job?.kind === 'avatar') {
    const fits = await db.jobs3d.find({ avatarId: id, status: { $ne: 'cancelled' } }, { projection: { _id: 1 } }).toArray();
    for (const f of fits) await cancel(db, f._id);
  }
}

/** The shopper is still looking: keep the avatar or fit another 2 hours. */
export async function touch(db: Db, id: ObjectId, now: Date): Promise<void> {
  await db.jobs3d.updateOne({ _id: id, kind: { $in: ['avatar', 'fit'] } }, { $set: { expireAt: new Date(now.getTime() + AVATAR_KEEP_MS) } });
}

/** Deletes avatars and fits past their time, with their files. Garment models have no expiry. */
export async function sweep(db: Db, now: Date): Promise<number> {
  const old = await db.jobs3d.find({ expireAt: { $lt: now } }, { projection: { _id: 1 } }).toArray();
  for (const j of old) {
    await dropAllFiles(db, j._id);
    await db.jobs3d.deleteOne({ _id: j._id });
  }
  return old.length;
}

export interface Job3dView {
  id: string;
  kind: Job3dKind;
  status: Job3dStatus;
  stage: string;
  progress: number;
  files?: Record<string, string>;
  meta?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export function view(job: Job3dDoc, assetUrl: (f: FileRef) => string): Job3dView {
  return {
    id: job._id.toHexString(),
    kind: job.kind,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    ...(job.result ? { files: Object.fromEntries(job.result.files.map((f) => [f.name, assetUrl(f)])), meta: job.result.meta } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}
