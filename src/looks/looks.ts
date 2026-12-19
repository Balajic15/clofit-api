import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.js';
import { parseId, type Db, type LookDoc } from '../db.js';
import type { Deps } from '../deps.js';
import { garmentView } from '../garments/garments.js';
import { HttpError, notFound, parseBody } from '../http.js';

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  garmentIds: z.array(z.string()).min(1).max(4),
  /** Lets a shop visitor save an item from that shop's rack. */
  rackToken: z.string().max(100).optional(),
});

/**
 * Saves a look. Each garment must be the user's own, or an item on the rack
 * whose QR token the user holds.
 */
export async function createLook(db: Db, userId: ObjectId, input: z.infer<typeof createSchema>): Promise<LookDoc> {
  const ids = input.garmentIds.map(parseId);
  if (ids.some((i) => !i)) throw notFound();
  const shop = input.rackToken ? await db.shops.findOne({ qrToken: input.rackToken }) : null;
  const allowed = await db.garments.countDocuments({
    _id: { $in: ids as ObjectId[] },
    $or: [{ ownerId: userId }, ...(shop ? [{ shopId: shop._id }] : [])],
  });
  if (allowed !== new Set(input.garmentIds).size) throw notFound();
  const doc: LookDoc = { _id: new ObjectId(), userId, garmentIds: ids as ObjectId[], name: input.name, createdAt: new Date() };
  await db.looks.insertOne(doc);
  return doc;
}

export function looksRouter(deps: Deps): Router {
  const r = Router();
  r.use(requireAuth(deps));

  r.post('/', async (req, res) => {
    const body = parseBody(createSchema, req.body);
    const look = await createLook(deps.db, req.user!.id, body);
    res.status(201).json({ id: look._id, name: look.name, garmentIds: look.garmentIds, createdAt: look.createdAt });
  });

  r.get('/', async (req, res) => {
    const looks = await deps.db.looks.find({ userId: req.user!.id }).sort({ createdAt: -1 }).limit(200).toArray();
    const ids = [...new Set(looks.flatMap((l) => l.garmentIds.map((g) => g.toHexString())))].map((s) => new ObjectId(s));
    const garments = await deps.db.garments.find({ _id: { $in: ids } }).toArray();
    const byId = new Map(garments.map((g) => [g._id.toHexString(), garmentView(g)]));
    res.json(
      looks.map((l) => ({
        id: l._id,
        name: l.name,
        createdAt: l.createdAt,
        garments: l.garmentIds.map((g) => byId.get(g.toHexString())).filter(Boolean),
      })),
    );
  });

  r.delete('/:id', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const out = await deps.db.looks.deleteOne({ _id: id, userId: req.user!.id });
    if (!out.deletedCount) throw notFound();
    res.status(204).end();
  });

  return r;
}
