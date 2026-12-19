import { Router } from 'express';
import { requireAuth } from './auth/auth.js';
import type { Deps } from './deps.js';
import { deleteFabric } from './garments/fabrics.js';

/** DELETE /me: the account and everything it owns. */
export function meRouter(deps: Deps): Router {
  const r = Router();
  r.get('/', requireAuth(deps), async (req, res) => {
    const u = await deps.db.users.findOne({ _id: req.user!.id }, { projection: { email: 1, role: 1 } });
    res.json({ id: u!._id, email: u!.email, role: u!.role });
  });

  r.delete('/', requireAuth(deps), async (req, res) => {
    const userId = req.user!.id;
    const { db } = deps;
    const garments = await db.garments.find({ ownerId: userId }, { projection: { _id: 1, fabricId: 1 } }).toArray();
    for (const g of garments) await deleteFabric(db, g.fabricId);
    // Fabric files whose garment was never saved.
    const loose = await db.fabrics.find({ 'metadata.ownerId': userId }).toArray();
    for (const f of loose) await deleteFabric(db, f._id);
    const shops = await db.shops.find({ ownerId: userId }, { projection: { _id: 1 } }).toArray();
    const shopIds = shops.map((s) => s._id);
    const garmentIds = garments.map((g) => g._id);
    await Promise.all([
      db.garments.deleteMany({ ownerId: userId }),
      db.looks.deleteMany({ userId }),
      db.chats.deleteMany({ userId }),
      db.orders.deleteMany({ shopId: { $in: shopIds } }),
      db.shops.deleteMany({ ownerId: userId }),
      // Other people's looks no longer point at this shop's items.
      db.looks.updateMany({ garmentIds: { $in: garmentIds } }, { $pullAll: { garmentIds } }),
    ]);
    await db.users.deleteOne({ _id: userId });
    res.status(204).end();
  });
  return r;
}
