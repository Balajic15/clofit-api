/** 3D jobs: a shopper's avatar, a shop garment's model, and a garment fitted to an avatar. */
import type { ObjectId } from 'mongodb';

export type Job3dKind = 'garment3d' | 'avatar' | 'fit';
export type Job3dStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** One stored file of a job: an input photo or a result (GLB or JSON), in the "assets3d" bucket. */
export interface FileRef {
  name: string;
  fileId: ObjectId;
  mime: string;
  bytes: number;
}

export interface Job3dDoc {
  _id: ObjectId;
  kind: Job3dKind;
  status: Job3dStatus;
  /** Words for the shopper, e.g. "Building your shape". */
  stage: string;
  /** 0..100 */
  progress: number;
  /** Same work, same key: a repeated request returns the job already made (unique). */
  cacheKey: string;
  userId?: ObjectId;
  garmentId?: ObjectId;
  /** fit: the avatar job it fits to. */
  avatarId?: ObjectId;
  /** fit: the garment3d job whose model it uses. */
  garmentJobId?: ObjectId;
  size?: string;
  inputs: FileRef[];
  params: Record<string, unknown>;
  result?: { files: FileRef[]; meta: Record<string, unknown> };
  error?: { code: string; message: string };
  attempts: number;
  gpuSeconds: number;
  /** Seconds per stage, as the worker measured them. */
  timings: Record<string, number>;
  /** The day whose allowance this job used, so a failed job can give it back. */
  budgetDay: string;
  createdAt: Date;
  updatedAt: Date;
  lastProgressAt: Date;
  /** Set while a dispatcher holds the job (see store.dispatched). */
  dispatchUntil?: Date;
  /** A garment model waiting for tomorrow's free GPU allowance is queued again after this. */
  notBefore?: Date;
  finishedAt?: Date;
  /** Avatars and fits only: deleted with their files 2 hours after last use. */
  expireAt?: Date;
}

export interface GpuUsageDoc {
  _id: string; // "YYYY-MM" (month) or "YYYY-MM-DD" (day)
  seconds: number;
  usd: number;
}

/**
 * Each job type has its own BullMQ queue, and each queue its own Redis database when there are enough
 * (REDIS_URLS): free Redis plans limit commands per database, so splitting keeps each under its limit.
 * "standby" takes any job whose own Redis doesn't answer.
 */
export type QueueName = Job3dKind | 'standby';
export const QUEUES: QueueName[] = ['avatar', 'garment3d', 'fit', 'standby'];
/** Jobs each queue runs at once: GPU work is costly, fits are cheap CPU work. */
export const CONCURRENCY: Record<QueueName, number> = { avatar: 2, garment3d: 1, fit: 4, standby: 2 };

/** Lower runs first: a shopper waiting on their avatar beats a shop's garment model. */
export const PRIORITY: Record<Job3dKind, number> = { avatar: 1, garment3d: 5, fit: 1 };
