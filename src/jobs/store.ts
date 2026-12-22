/** Try-on jobs in MongoDB: keys, files, the daily allowance and the client's view of a job. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ObjectId } from 'mongodb';
import type { Db, JobKind, TryOnJobDoc } from '../db.js';
import type { Job3dKind } from '../three/types.js';

/** Unfinished jobs and results are kept at most this long; the sweeper deletes them. */
export const JOB_MAX_MS = 30 * 60_000;
/** A finished result stays fetchable this long (a page reload can pick it up again). */
export const RESULT_KEEP_MS = 15 * 60_000;
/** Shop tablet: forgotten this long after the tablet last asked. */
export const TABLET_IDLE_MS = 90_000;
/** A job still waiting after this long is given up: the queue is too long to be useful. */
export const QUEUE_MAX_MS = 5 * 60_000;
/** Backstop for files whose job is already gone. */
const FILE_MAX_MS = 60 * 60_000;

/** The secret that lets one browser follow one job. Derived, so it is never stored. */
export function jobKey(secret: string, id: ObjectId): string {
  return createHmac('sha256', secret).update(`tryon-job:${id.toHexString()}`).digest('base64url').slice(0, 32);
}

export function keyMatches(secret: string, id: ObjectId, given: unknown): boolean {
  if (typeof given !== 'string' || given.length !== 32) return false;
  return timingSafeEqual(Buffer.from(jobKey(secret, id)), Buffer.from(given));
}

export function idemHash(key: string): string {
  return createHash('sha256').update(`tryon-idem:${key}`).digest('hex');
}

export function day(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Takes one from today's allowance for `kind`; false when it is used up. Shared by every server. */
export async function reserve(db: Db, kind: JobKind | Job3dKind, limit: number, now: Date): Promise<boolean> {
  if (limit <= 0) return false;
  const d = day(now);
  try {
    await db.aiUsage.updateOne(
      { _id: `${d}:${kind}`, used: { $lt: limit } },
      { $inc: { used: 1 }, $setOnInsert: { expireAt: new Date(now.getTime() + 3 * 86_400_000) } },
      { upsert: true },
    );
    return true;
  } catch (e) {
    // The day's document exists and is full: the filter missed and the upsert hit the unique _id.
    if ((e as { code?: number }).code === 11000) return false;
    throw e;
  }
}

export async function giveBack(db: Db, kind: JobKind | Job3dKind, budgetDay: string): Promise<void> {
  await db.aiUsage.updateOne({ _id: `${budgetDay}:${kind}`, used: { $gt: 0 } }, { $inc: { used: -1 } });
}

export async function putFile(db: Db, data: Buffer, mime: string, now: Date): Promise<ObjectId> {
  const up = db.tryonFiles.openUploadStream('tryon', { metadata: { mime, expireAt: new Date(now.getTime() + FILE_MAX_MS) } });
  await new Promise<void>((resolve, reject) => {
    Readable.from([data]).pipe(up).on('finish', () => resolve()).on('error', reject);
  });
  return up.id as ObjectId;
}

export async function getFile(db: Db, id: ObjectId): Promise<{ mime: string; data: Buffer } | null> {
  const file = await db.tryonFiles.find({ _id: id }).next();
  if (!file) return null;
  const chunks: Buffer[] = [];
  for await (const c of db.tryonFiles.openDownloadStream(id)) chunks.push(c as Buffer);
  return { mime: (file.metadata?.mime as string) ?? 'application/octet-stream', data: Buffer.concat(chunks) };
}

export async function dropFile(db: Db, id: ObjectId | undefined): Promise<void> {
  if (!id) return;
  try {
    await db.tryonFiles.delete(id);
  } catch {
    // Already gone.
  }
}

/** Deletes the job's input pictures (the shopper's photo first of all). */
export async function dropInputs(db: Db, job: Pick<TryOnJobDoc, 'input'>): Promise<void> {
  await Promise.all([dropFile(db, job.input.personId), dropFile(db, job.input.garmentFileId), dropFile(db, job.input.cutoutId)]);
}

const MESSAGES: Record<string, string> = {
  photo_rejected: 'The AI could not use this photo. Use a clear photo of one person, standing, from head to below the knees.',
  photo_not_allowed: 'This photo cannot be used. Please choose another photo.',
  photo_unreadable: 'This photo could not be read. Please choose another photo.',
  ai_busy: 'Too many try-ons right now, or today’s allowance is used up. Please try again later.',
  ai_unavailable: 'The AI service is not answering right now. Please try again in a few minutes.',
  expired: 'This try-on has expired. Please start again.',
  garment_gone: 'This item is no longer available.',
  failed: 'Something went wrong. Please try again.',
};

export function jobError(code: keyof typeof MESSAGES | string) {
  return { code, message: MESSAGES[code] ?? MESSAGES.failed! };
}

/** What a browser may see about its job. No inputs, ids of files, or other people's data. */
export async function jobView(db: Db, j: TryOnJobDoc) {
  const position =
    j.status === 'queued' ? (await db.tryonJobs.countDocuments({ status: { $in: ['queued', 'running'] }, createdAt: { $lt: j.createdAt } }, { limit: 50 })) + 1 : undefined;
  return {
    id: j._id.toHexString(),
    kind: j.kind,
    status: j.status,
    stage: j.stage,
    ...(position ? { position } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.result ? { result: { url: `/v1/tryon/jobs/${j._id.toHexString()}/result`, mime: j.result.mime, provider: j.result.provider } } : {}),
    createdAt: j.createdAt,
    expiresAt: j.expireAt,
  };
}
