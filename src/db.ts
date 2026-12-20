import { GridFSBucket, MongoClient, ObjectId, type Collection, type Db as MongoDb } from 'mongodb';
import type { GarmentSpec } from './shared/garment-spec.js';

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
  ]);
  return out;
}

/** Parses an id from a URL; a malformed one is treated as "not found". */
export function parseId(raw: unknown): ObjectId | null {
  return typeof raw === 'string' && ObjectId.isValid(raw) && raw.length === 24 ? new ObjectId(raw) : null;
}
