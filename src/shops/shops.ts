import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { MongoServerError, ObjectId } from 'mongodb';
import { z } from 'zod';
import { optionalAuth, requireAuth, requireShopRole } from '../auth/auth.js';
import { ORDER_DAYS, parseId, type OrderDoc, type OrderStatus } from '../db.js';
import type { Deps } from '../deps.js';
import { SIZES, garmentView } from '../garments/garments.js';
import { HttpError, notFound, parseBody } from '../http.js';
import { limiter } from '../limits.js';

const newToken = () => randomBytes(18).toString('base64url');

/** The customer's key for one order. Derived, so a repeated request gets the same key back. */
function customerKey(secret: string, requestId: string): string {
  return createHmac('sha256', secret).update(`order:${requestId}`).digest('base64url');
}

function keyMatches(secret: string, order: OrderDoc, key: unknown): boolean {
  if (typeof key !== 'string') return false;
  const want = Buffer.from(customerKey(secret, order.requestId));
  const got = Buffer.from(key);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Shop owner moves: sent → accepted | declined, accepted → collected. */
const SHOP_MOVES: Record<OrderStatus, OrderStatus[]> = {
  sent: ['accepted', 'declined'],
  accepted: ['collected'],
  declined: [],
  collected: [],
  cancelled: [],
};

const STATUS_ORDER: Record<OrderStatus, number> = { sent: 0, accepted: 1, declined: 2, collected: 3, cancelled: 4 };

const orderSchema = z.object({
  token: z.string().min(1).max(100),
  garmentId: z.string(),
  size: z.enum(SIZES),
  customerName: z.string().trim().min(1).max(60),
  customerPhone: z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, 'Phone number looks wrong'),
  requestId: z.uuid(),
});

const patchSchema = z.union([
  z.object({ status: z.enum(['accepted', 'declined', 'collected']) }).strict(),
  z.object({ status: z.literal('cancelled'), key: z.string().max(100) }).strict(),
]);

function customerView(o: OrderDoc, shopName: string) {
  return { id: o._id, garmentId: o.garmentId, name: o.garmentName, size: o.size, price: o.price, rack: o.rack, status: o.status, shopName, createdAt: o.createdAt };
}

function shopView(o: OrderDoc) {
  return {
    id: o._id,
    garmentId: o.garmentId,
    name: o.garmentName,
    size: o.size,
    price: o.price,
    rack: o.rack,
    status: o.status,
    customerName: o.customerName,
    customerPhone: o.customerPhone,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

export function shopsRouter(deps: Deps): Router {
  const r = Router();
  const auth = requireAuth(deps);

  r.post('/', auth, requireShopRole, async (req, res) => {
    const { name } = parseBody(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
    const doc = { _id: new ObjectId(), ownerId: req.user!.id, name, qrToken: newToken(), createdAt: new Date() };
    try {
      await deps.db.shops.insertOne(doc);
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) throw new HttpError(409, 'shop_exists', 'You already have a shop');
      throw e;
    }
    res.status(201).json({ id: doc._id, name: doc.name, qrToken: doc.qrToken });
  });

  r.get('/me', auth, requireShopRole, async (req, res) => {
    const shop = await deps.db.shops.findOne({ ownerId: req.user!.id });
    if (!shop) throw notFound();
    res.json({ id: shop._id, name: shop.name, qrToken: shop.qrToken });
  });

  // A new QR token; the old printed code stops working.
  r.post('/me/qr', auth, requireShopRole, async (req, res) => {
    const shop = await deps.db.shops.findOneAndUpdate({ ownerId: req.user!.id }, { $set: { qrToken: newToken() } }, { returnDocument: 'after' });
    if (!shop) throw notFound();
    res.json({ id: shop._id, name: shop.name, qrToken: shop.qrToken });
  });

  r.get('/:id/orders', auth, requireShopRole, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const shop = await deps.db.shops.findOne({ _id: id, ownerId: req.user!.id });
    if (!shop) throw notFound();
    const orders = await deps.db.orders.find({ shopId: shop._id }).sort({ createdAt: -1 }).limit(300).toArray();
    // New requests first, then the rest, newest first within each status.
    orders.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.createdAt.getTime() - a.createdAt.getTime());
    res.json(orders.map(shopView));
  });

  return r;
}

export function rackRouter(deps: Deps): Router {
  const r = Router();
  r.get('/:token', limiter(deps, { windowMs: 60 * 1000, limit: 120 }), async (req, res) => {
    const shop = await deps.db.shops.findOne({ qrToken: req.params.token });
    if (!shop) throw notFound();
    const items = await deps.db.garments.find({ shopId: shop._id }).sort({ createdAt: -1 }).limit(500).toArray();
    res.json({ shop: { id: shop._id, name: shop.name }, items: items.map((g) => garmentView(g, shop.qrToken)) });
  });
  return r;
}

export function ordersRouter(deps: Deps): Router {
  const r = Router();

  // Customers need no account: the shop tablet stores nothing about them.
  r.post('/', limiter(deps, { windowMs: 60 * 60 * 1000, limit: 30 }), async (req, res) => {
    const body = parseBody(orderSchema, req.body);
    const shop = await deps.db.shops.findOne({ qrToken: body.token });
    const garmentId = parseId(body.garmentId);
    if (!shop || !garmentId) throw notFound();
    const g = await deps.db.garments.findOne({ _id: garmentId, shopId: shop._id });
    if (!g) throw notFound();
    if (!g.sizes?.includes(body.size)) throw new HttpError(409, 'size_unavailable', 'This size is not in stock');
    const now = new Date();
    const doc: OrderDoc = {
      _id: new ObjectId(),
      shopId: shop._id,
      garmentId: g._id,
      garmentName: g.name,
      size: body.size,
      customerName: body.customerName,
      customerPhone: body.customerPhone,
      status: 'sent',
      price: g.price ?? 0,
      rack: g.rack ?? '',
      requestId: body.requestId,
      createdAt: now,
      updatedAt: now,
      expireAt: new Date(now.getTime() + ORDER_DAYS * 86_400_000),
    };
    let order = doc;
    let status = 201;
    try {
      await deps.db.orders.insertOne(doc);
    } catch (e) {
      if (!(e instanceof MongoServerError && e.code === 11000)) throw e;
      // The same request again (a double tap or a retry): answer with the first order.
      const first = await deps.db.orders.findOne({ requestId: body.requestId });
      if (!first || !first.shopId.equals(shop._id) || !first.garmentId.equals(g._id)) throw new HttpError(409, 'duplicate_request', 'Please try again');
      order = first;
      status = 200;
    }
    res.status(status).json({ ...customerView(order, shop.name), key: customerKey(deps.jwtSecret, order.requestId) });
  });

  // The customer checks the answer with the key they got when sending.
  r.get('/:id', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const o = await deps.db.orders.findOne({ _id: id });
    if (!o || !keyMatches(deps.jwtSecret, o, req.query.key)) throw notFound();
    const shop = await deps.db.shops.findOne({ _id: o.shopId }, { projection: { name: 1 } });
    res.json(customerView(o, shop?.name ?? ''));
  });

  r.patch('/:id', optionalAuth(deps), async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const body = parseBody(patchSchema, req.body);

    if (body.status === 'cancelled') {
      const o = await deps.db.orders.findOne({ _id: id });
      if (!o || !keyMatches(deps.jwtSecret, o, body.key)) throw notFound();
      const done = await deps.db.orders.findOneAndUpdate(
        { _id: id, status: 'sent' },
        { $set: { status: 'cancelled', updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      if (!done) throw new HttpError(409, 'already_answered', 'The shop has already answered this request');
      const shop = await deps.db.shops.findOne({ _id: o.shopId }, { projection: { name: 1 } });
      res.json(customerView(done, shop?.name ?? ''));
      return;
    }

    if (!req.user || req.user.role !== 'shop') throw notFound();
    const shop = await deps.db.shops.findOne({ ownerId: req.user.id });
    if (!shop) throw notFound();
    const from = (Object.keys(SHOP_MOVES) as OrderStatus[]).filter((s) => SHOP_MOVES[s].includes(body.status));
    const done = await deps.db.orders.findOneAndUpdate(
      { _id: id, shopId: shop._id, status: { $in: from } },
      { $set: { status: body.status, updatedAt: new Date() } },
      { returnDocument: 'after' },
    );
    if (!done) {
      const exists = await deps.db.orders.countDocuments({ _id: id, shopId: shop._id }, { limit: 1 });
      if (!exists) throw notFound();
      throw new HttpError(409, 'bad_move', `This request cannot be marked ${body.status} now`);
    }
    res.json(shopView(done));
  });

  return r;
}
