import { Router } from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { couldNotRead, readGarment, NOT_SUPPORTED_TEXT } from '../agent/read-garment.js';
import { optionalAuth, requireAuth } from '../auth/auth.js';
import { parseId, type GarmentDoc } from '../db.js';
import type { Deps } from '../deps.js';
import { HttpError, notFound, parseBody } from '../http.js';
import { CUTOUT_LIMITS, FABRIC_LIMITS, checkImage } from '../images.js';
import { limiter } from '../limits.js';
import { fitToShape, garmentSpecSchema, needsConfirmation } from '../shared/garment-spec.js';
import { canSeeGarment, deleteFabric, storeFabric } from './fabrics.js';

export const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as const;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: CUTOUT_LIMITS.maxBytes, files: 2, fields: 4 } });
const fabricAndPhoto = upload.fields([{ name: 'fabric', maxCount: 1 }, { name: 'photo', maxCount: 1 }]);
type Files = Record<string, Express.Multer.File[] | undefined>;

const shopFields = {
  price: z.number().int().min(0).max(10_000_000),
  rack: z.string().trim().min(1).max(20),
  sizes: z.array(z.enum(SIZES)).min(1).max(SIZES.length),
  tags: z.array(z.string().trim().toLowerCase().min(1).max(30)).max(12).default([]),
};

/** Centimetres of real cloth one fabric tile covers, so a print shows at its real size (0: not tiled). */
const tileCm = z.number().min(0).max(200).default(0);

const createSchema = z.discriminatedUnion('forShop', [
  z.object({ forShop: z.literal(false).default(false), name: z.string().trim().min(1).max(80), spec: garmentSpecSchema, tileCm }),
  z.object({ forShop: z.literal(true), name: z.string().trim().min(1).max(80), spec: garmentSpecSchema, tileCm, ...shopFields }),
]);

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    spec: garmentSpecSchema,
    price: shopFields.price,
    rack: shopFields.rack,
    sizes: shopFields.sizes,
    tags: shopFields.tags,
  })
  .partial()
  .strict();

/** The garment as the app sees it. `rackToken` is added to the fabric link for shop visitors. */
export function garmentView(g: GarmentDoc, rackToken?: string) {
  return {
    id: g._id,
    name: g.name,
    spec: g.spec,
    tileCm: g.tileCm ?? 0,
    hasPhoto: !!g.photoId,
    ...(g.photoId ? { photoUrl: `/garments/${g._id.toHexString()}/photo${rackToken ? `?t=${encodeURIComponent(rackToken)}` : ''}` } : {}),
    fabricUrl: `/fabrics/${g.fabricId.toHexString()}${rackToken ? `?t=${encodeURIComponent(rackToken)}` : ''}`,
    ...(g.shopId ? { shopId: g.shopId, price: g.price, rack: g.rack, sizes: g.sizes, tags: g.tags ?? [] } : {}),
  };
}

export function garmentsRouter(deps: Deps): Router {
  const r = Router();
  const auth = requireAuth(deps);

  // Cut-out in, GarmentSpec out. The cut-out is never stored.
  r.post('/read', auth, limiter(deps, { windowMs: 60 * 60 * 1000, limit: 40 }), upload.single('cutout'), async (req, res) => {
    const mime = await checkImage(req.file?.buffer, CUTOUT_LIMITS);
    const out = await readGarment(deps.model, req.file!.buffer, mime);
    if ('notSupported' in out) {
      res.json({ notSupported: out.notSupported, message: NOT_SUPPORTED_TEXT[out.notSupported] });
      return;
    }
    res.json({ spec: out, needsConfirmation: needsConfirmation(out), couldNotRead: couldNotRead(out) });
  });

  r.get('/', auth, async (req, res) => {
    const shopOnly = req.query.shop === '1';
    const list = await deps.db.garments
      .find({ ownerId: req.user!.id, shopId: { $exists: shopOnly } })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();
    res.json(list.map((g) => garmentView(g)));
  });

  // multipart: "fabric" = the fabric picture, "photo" (optional) = the whole garment cut out,
  // "data" = JSON with name, spec and shop fields.
  r.post('/', auth, fabricAndPhoto, async (req, res) => {
    const files = (req.files ?? {}) as Files;
    const fabric = files['fabric']?.[0];
    const photo = files['photo']?.[0];
    let raw: unknown;
    try {
      raw = JSON.parse(String(req.body?.data ?? ''));
    } catch {
      throw new HttpError(400, 'bad_request', 'Field "data" must be JSON');
    }
    const body = parseBody(createSchema, raw);
    const mime = await checkImage(fabric?.buffer, FABRIC_LIMITS);
    const photoMime = photo ? await checkImage(photo.buffer, CUTOUT_LIMITS) : undefined;
    let shopId: ObjectId | undefined;
    if (body.forShop) {
      if (req.user!.role !== 'shop') throw new HttpError(403, 'forbidden', 'Only shop accounts can add rack items');
      const shop = await deps.db.shops.findOne({ ownerId: req.user!.id });
      if (!shop) throw new HttpError(409, 'no_shop', 'Create your shop first');
      shopId = shop._id;
    }
    const fabricId = await storeFabric(deps.db, req.user!.id, fabric!.buffer, mime);
    const photoId = photo && photoMime ? await storeFabric(deps.db, req.user!.id, photo.buffer, photoMime, 'photo') : undefined;
    const doc: GarmentDoc = {
      _id: new ObjectId(),
      ownerId: req.user!.id,
      spec: fitToShape(body.spec),
      fabricId,
      ...(photoId ? { photoId } : {}),
      name: body.name,
      tileCm: body.tileCm,
      createdAt: new Date(),
      ...(body.forShop ? { shopId, price: body.price, rack: body.rack, sizes: body.sizes, tags: body.tags } : {}),
    };
    try {
      await deps.db.garments.insertOne(doc);
    } catch (e) {
      // Do not leave a fabric file with no garment.
      await deleteFabric(deps.db, fabricId);
      if (photoId) await deleteFabric(deps.db, photoId);
      throw e;
    }
    res.status(201).json(garmentView(doc));
  });

  r.patch('/:id', auth, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const body = parseBody(patchSchema, req.body);
    const current = await deps.db.garments.findOne({ _id: id, ownerId: req.user!.id });
    if (!current) throw notFound();
    const isShopField = body.price !== undefined || body.rack !== undefined || body.sizes !== undefined || body.tags !== undefined;
    if (isShopField && !current.shopId) throw new HttpError(400, 'bad_request', 'Price, rack, sizes and tags are for shop items');
    const set: Partial<GarmentDoc> = { ...body, ...(body.spec ? { spec: fitToShape(body.spec) } : {}) };
    const updated = await deps.db.garments.findOneAndUpdate({ _id: id, ownerId: req.user!.id }, { $set: set }, { returnDocument: 'after' });
    if (!updated) throw notFound();
    res.json(garmentView(updated));
  });

  // The whole-garment picture, for the 360° look: the owner, or a visitor with the shop's code.
  r.get('/:id/photo', optionalAuth(deps), async (req, res) => {
    const id = parseId(req.params.id);
    const g = id ? await deps.db.garments.findOne({ _id: id }) : null;
    const rackToken = typeof req.query.t === 'string' ? req.query.t : undefined;
    if (!g?.photoId || !(await canSeeGarment(deps.db, g, { userId: req.user?.id, rackToken }))) throw notFound();
    const file = await deps.db.fabrics.find({ _id: g.photoId }).next();
    if (!file) throw notFound();
    res.setHeader('Content-Type', (file.metadata?.mime as string) ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    deps.db.fabrics
      .openDownloadStream(g.photoId)
      .on('error', () => {
        if (!res.headersSent) res.status(404).json({ error: 'not_found', message: 'Not found' });
        else res.destroy();
      })
      .pipe(res);
  });

  // Adds or replaces the whole-garment picture of an item saved before pictures were kept.
  r.put('/:id/photo', auth, upload.single('photo'), async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const g = await deps.db.garments.findOne({ _id: id, ownerId: req.user!.id });
    if (!g) throw notFound();
    const mime = await checkImage(req.file?.buffer, CUTOUT_LIMITS);
    const photoId = await storeFabric(deps.db, req.user!.id, req.file!.buffer, mime, 'photo');
    const updated = await deps.db.garments.findOneAndUpdate({ _id: id, ownerId: req.user!.id }, { $set: { photoId } }, { returnDocument: 'after' });
    if (g.photoId) await deleteFabric(deps.db, g.photoId);
    if (!updated) {
      await deleteFabric(deps.db, photoId);
      throw notFound();
    }
    res.json(garmentView(updated));
  });

  r.delete('/:id', auth, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const g = await deps.db.garments.findOneAndDelete({ _id: id, ownerId: req.user!.id });
    if (!g) throw notFound();
    await deleteFabric(deps.db, g.fabricId);
    if (g.photoId) await deleteFabric(deps.db, g.photoId);
    await deps.db.looks.updateMany({ garmentIds: g._id }, { $pull: { garmentIds: g._id } });
    res.status(204).end();
  });

  return r;
}
