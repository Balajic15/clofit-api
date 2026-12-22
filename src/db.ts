import { GridFSBucket, MongoClient, ObjectId, type Collection, type Db as MongoDb } from 'mongodb';
import type { GarmentSpec } from './shared/garment-spec.js';
import type { GpuUsageDoc, Job3dDoc } from './three/types.js';

export type Role = 'user' | 'shop';
export type OrderStatus = 'sent' | 'accepted' | 'declined' | 'collected' | 'cancelled';

export interface UserDoc {
  _id: ObjectId;
  email: string;
  passwordHash: string;
  role: Role;
  consentVersion: string;
  consentAt: Date;
  createdAt: Date;
}

export interface ShopDoc {
  _id: ObjectId;
  ownerId: ObjectId;
  name: string;
  qrToken: string;
  createdAt: Date;
}

export interface GarmentDoc {
  _id: ObjectId;
  ownerId: ObjectId;
  shopId?: ObjectId;
  spec: GarmentSpec;
  fabricId: ObjectId;
  /** The whole garment, cut out of the shop's photo, for realistic try-on. Older items have none. */
  photoId?: ObjectId;
  name: string;
  tileCm?: number;
  price?: number; // whole rupees, shop items only
  rack?: string;
  sizes?: string[];
  tags?: string[]; // occasions and words the agent can search, shop items only
  /** The newest 3D model job made for this shop item. */
  asset3dJobId?: ObjectId;
  createdAt: Date;
}

export interface OrderDoc {
  _id: ObjectId;
  shopId: ObjectId;
  garmentId: ObjectId;
  garmentName: string;
  size: string;
  customerName: string;
  customerPhone: string;
  status: OrderStatus;
  price: number; // price at the time
  rack: string;
  requestId: string; // makes a double tap create one order
  createdAt: Date;
  updatedAt: Date;
  /** The customer's name and phone are deleted with the order at this time. */
  expireAt: Date;
}

/** Order requests, with the customer's name and phone, are kept this long. */
export const ORDER_DAYS = 90;

export interface LookDoc {
  _id: ObjectId;
  userId: ObjectId;
  garmentIds: ObjectId[];
  name: string;
  createdAt: Date;
}

export interface ChatDoc {
  _id: ObjectId;
  userId: ObjectId;
  messages: unknown[];
  pending?: { id: string; tool: 'save_look'; args: { garmentIds: string[]; name: string } } | null;
  updatedAt: Date;
}

export type JobKind = 'dress' | 'model';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type JobStage = 'waiting' | 'dressing' | 'modelling' | 'retrying' | 'done';

/**
 * One AI try-on step (dress a photo, or make a 3D model of the result). Its pictures live in the
 * private "tryon_files" bucket and are deleted when the job ends or expires, whichever is first.
 */
export interface TryOnJobDoc {
  _id: ObjectId;
  kind: JobKind;
  status: JobStatus;
  stage: JobStage;
  userId?: ObjectId;
  /** Shop tablet: everything goes 90 s after the tablet last asked about the job. */
  tablet: boolean;
  /** sha256 of the client's Idempotency-Key, so a repeated tap returns the same job. */
  idemHash?: string;
  /** The dress job a model job was made from (one model per dress job). */
  parentId?: ObjectId;
  input: {
    personId?: ObjectId;
    /** A shop item: its picture is read from the garment when the job runs. */
    garmentId?: ObjectId;
    /** A user's own cloth, uploaded with the job. */
    garmentFileId?: ObjectId;
    cutoutId?: ObjectId;
    spec?: GarmentSpec;
  };
  result?: { fileId: ObjectId; mime: string; provider: string; cost: number };
  error?: { code: string; message: string };
  attempts: number;
  maxAttempts: number;
  runAfter: Date;
  leaseUntil?: Date;
  workerId?: string;
  /** The day whose AI allowance this job used, so a failed job can give it back. */
  budgetDay: string;
  createdAt: Date;
  updatedAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  expireAt: Date;
}

export interface AiUsageDoc {
  _id: string; // "YYYY-MM-DD:dress"
  used: number;
  expireAt: Date;
}

export interface Db {
  client: MongoClient;
  db: MongoDb;
  users: Collection<UserDoc>;
  shops: Collection<ShopDoc>;
  garments: Collection<GarmentDoc>;
  orders: Collection<OrderDoc>;
  looks: Collection<LookDoc>;
  chats: Collection<ChatDoc>;
  fabrics: GridFSBucket;
  tryonJobs: Collection<TryOnJobDoc>;
  aiUsage: Collection<AiUsageDoc>;
  /** Shopper photos and AI results while a job lasts. Never kept past the job. */
  tryonFiles: GridFSBucket;
  /** 3D jobs: avatars, garment models, fits. */
  jobs3d: Collection<Job3dDoc>;
  /** Their input photos and GLB results. Avatars and fits go 2 hours after last use; garment models stay. */
  assets3d: GridFSBucket;
  /** GPU time per month, for the spending cap. */
  gpuUsage: Collection<GpuUsageDoc>;
}

const THIRTY_DAYS = 30 * 24 * 60 * 60;

export async function connectDb(uri: string, dbName: string): Promise<Db> {
  const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 10_000, maxPoolSize: 20, appName: 'clofit-api' });
  const db = client.db(dbName);
  const out: Db = {
    client,
    db,
    users: db.collection('users'),
    shops: db.collection('shops'),
    garments: db.collection('garments'),
    orders: db.collection('orders'),
    looks: db.collection('looks'),
    chats: db.collection('chats'),
    fabrics: new GridFSBucket(db, { bucketName: 'fabrics' }),
    tryonJobs: db.collection('tryon_jobs'),
    aiUsage: db.collection('ai_usage'),
    tryonFiles: new GridFSBucket(db, { bucketName: 'tryon_files' }),
    jobs3d: db.collection('jobs3d'),
    assets3d: new GridFSBucket(db, { bucketName: 'assets3d' }),
    gpuUsage: db.collection('gpu_usage'),
  };
  await Promise.all([
    out.users.createIndex({ email: 1 }, { unique: true }),
    out.shops.createIndex({ ownerId: 1 }, { unique: true }),
    out.shops.createIndex({ qrToken: 1 }, { unique: true }),
    out.garments.createIndex({ ownerId: 1, createdAt: -1 }),
    out.garments.createIndex({ shopId: 1 }),
    out.garments.createIndex({ fabricId: 1 }),
    out.orders.createIndex({ requestId: 1 }, { unique: true }),
    out.orders.createIndex({ shopId: 1, createdAt: -1 }),
    out.orders.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
    out.looks.createIndex({ userId: 1, createdAt: -1 }),
    out.chats.createIndex({ userId: 1 }),
    out.chats.createIndex({ updatedAt: 1 }, { expireAfterSeconds: THIRTY_DAYS }),
    out.tryonJobs.createIndex({ status: 1, runAfter: 1, createdAt: 1 }),
    out.tryonJobs.createIndex({ status: 1, leaseUntil: 1 }),
    // The sweeper deletes expired jobs and their pictures; this TTL is a backstop for the records.
    out.tryonJobs.createIndex({ expireAt: 1 }, { expireAfterSeconds: 3600 }),
    out.tryonJobs.createIndex({ idemHash: 1 }, { unique: true, partialFilterExpression: { idemHash: { $type: 'string' } } }),
    out.tryonJobs.createIndex({ parentId: 1 }, { unique: true, partialFilterExpression: { parentId: { $type: 'objectId' } } }),
    out.aiUsage.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('tryon_files.files').createIndex({ 'metadata.expireAt': 1 }),
    out.jobs3d.createIndex({ cacheKey: 1 }, { unique: true }),
    out.jobs3d.createIndex({ status: 1, expireAt: 1 }),
    out.jobs3d.createIndex({ userId: 1, kind: 1, createdAt: -1 }),
    db.collection('assets3d.files').createIndex({ 'metadata.jobId': 1 }),
  ]);
  return out;
}

/** Parses an id from a URL; a malformed one is treated as "not found". */
export function parseId(raw: unknown): ObjectId | null {
  return typeof raw === 'string' && ObjectId.isValid(raw) && raw.length === 24 ? new ObjectId(raw) : null;
}
