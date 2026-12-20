import { Readable } from 'node:stream';
import { Router } from 'express';
import type { ObjectId } from 'mongodb';
import { optionalAuth } from '../auth/auth.js';
import { parseId, type Db, type GarmentDoc } from '../db.js';
import type { Deps } from '../deps.js';
import { notFound } from '../http.js';
import type { ImageType } from '../images.js';

export async function storeFabric(db: Db, ownerId: ObjectId, data: Buffer, mime: ImageType, kind: 'fabric' | 'photo' = 'fabric'): Promise<ObjectId> {
  const up = db.fabrics.openUploadStream(kind, { metadata: { ownerId, mime } });
  await new Promise<void>((resolve, reject) => {
    Readable.from([data]).pipe(up).on('finish', () => resolve()).on('error', reject);
  });
  return up.id as ObjectId;
}

export async function deleteFabric(db: Db, id: ObjectId): Promise<void> {
  try {
    await db.fabrics.delete(id);
  } catch {
    // Already gone.
  }
}

export async function readFile(db: Db, id: ObjectId): Promise<{ mime: string; data: Buffer } | null> {
  const file = await db.fabrics.find({ _id: id }).next();
  if (!file) return null;
  const chunks: Buffer[] = [];
  for await (const c of db.fabrics.openDownloadStream(id)) chunks.push(c as Buffer);
  return { mime: (file.metadata?.mime as string) ?? 'image/png', data: Buffer.concat(chunks) };
}

/** True when the requester may see this garment's fabric picture. */
export async function canSeeGarment(
  db: Db,
  g: GarmentDoc,
  who: { userId?: ObjectId; rackToken?: string },
): Promise<boolean> {
  if (who.userId && g.ownerId.equals(who.userId)) return true;
  if (!g.shopId) return false;
  if (who.rackToken) {
    const shop = await db.shops.findOne({ _id: g.shopId, qrToken: who.rackToken }, { projection: { _id: 1 } });
    if (shop) return true;
  }
  // A shop item the user saved in one of their looks.
  if (who.userId) return (await db.looks.countDocuments({ userId: who.userId, garmentIds: g._id }, { limit: 1 })) > 0;
  return false;
}

export function fabricsRouter(deps: Deps): Router {
  const r = Router();
  r.get('/:id', optionalAuth(deps), async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const g = await deps.db.garments.findOne({ fabricId: id });
    const rackToken = typeof req.query.t === 'string' ? req.query.t : undefined;
    if (!g || !(await canSeeGarment(deps.db, g, { userId: req.user?.id, rackToken }))) throw notFound();
    const file = await deps.db.fabrics.find({ _id: id }).next();
    if (!file) throw notFound();
    res.setHeader('Content-Type', (file.metadata?.mime as string) ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    deps.db.fabrics
      .openDownloadStream(id)
      .on('error', () => {
        // A read error must not take the server down.
        if (!res.headersSent) res.status(404).json({ error: 'not_found', message: 'Not found' });
        else res.destroy();
      })
      .pipe(res);
  });
  return r;
}
