/**
 * /v1/3d: a shopper's 3D avatar, a shop garment's 3D model, and a garment fitted to an avatar.
 * Requests only store the job and queue it; the dispatcher process runs it on the GPU worker.
 *
 *   GET    /v1/3d/status                    is 3D available right now
 *   POST   /v1/3d/warm                      wake the GPU worker early (the shopper opened the try-on page)
 *   POST   /v1/3d/avatars                   multipart "photo" (+ heightCm) → 202 job + key (200 when reused)
 *   POST   /v1/3d/garments/:garmentId       shop owner; multipart optional "back", "side" → 202 job
 *   GET    /v1/3d/garments/:garmentId       the item's newest 3D model job (?t= rack token for shoppers)
 *   POST   /v1/3d/fits                      {avatarId, avatarKey, garmentId, size} → 202 job + key (200 when reused)
 *   GET    /v1/3d/jobs/:id                  X-Job-Key → job view (keeps an avatar or fit 2 more hours)
 *   DELETE /v1/3d/avatars/:id               X-Job-Key → deletes the avatar, its fits and all their files
 *   GET    /v1/3d/assets/:jobId/:name       ?k=key (not needed for garment models) → the GLB or JSON
 */
import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { optionalAuth, requireAuth, requireShopRole } from '../auth/auth.js';
import { parseId } from '../db.js';
import type { Deps } from '../deps.js';
import { canSeeGarment, readFile } from '../garments/fabrics.js';
import { HttpError, notFound, parseBody, safeError } from '../http.js';
import { CUTOUT_LIMITS, PERSON_LIMITS, checkImage } from '../images.js';
import { day, giveBack, reserve } from '../jobs/store.js';
import { limiter } from '../limits.js';
import { overBudget, overDaily } from './budget.js';
import { avatarKey, cancel, createOrReuse, fitKey, garmentKey, jobKey3d, keyMatches3d, readAsset, touch, view, type FileIn } from './store.js';
import type { FileRef, Job3dDoc, Job3dKind } from './types.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PERSON_LIMITS.maxBytes, files: 2, fields: 4 } });
const avatarFields = z.object({ heightCm: z.coerce.number().int().min(120).max(220).optional() });
const fitBody = z.object({
  avatarId: z.string().length(24),
  avatarKey: z.string().length(32),
  garmentId: z.string().length(24),
  size: z.string().min(1).max(10),
});
const FULL_TODAY = 'Today’s free 3D allowance is used up. Please try again tomorrow, or try it on as a picture.';
const OFF = 'Seeing it in 3D isn’t available right now. You can still try it on as a picture.';
const BUSY = 'Today’s 3D try-ons are used up. Please try again tomorrow.';

const sha = (...parts: Buffer[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(createHash('sha256').update(p).digest());
  return h.digest('hex');
};

export function threeRouter(deps: Deps): Router {
  const r = Router();
  const limit = deps.aiDailyLimit ?? 60;
  const now = () => new Date();

  const assetUrl = (job: Job3dDoc) => (f: FileRef) =>
    `/v1/3d/assets/${job._id.toHexString()}/${encodeURIComponent(f.name)}${job.kind === 'garment3d' ? '' : `?k=${jobKey3d(deps.jwtSecret, job._id)}`}`;
  const out = (job: Job3dDoc) => view(job, assetUrl(job));

  /** 3D must be set up, and (for GPU work) this month's budget not used up. */
  async function three(gpu: boolean) {
    if (!deps.three) throw new HttpError(503, 'three_d_unavailable', OFF);
    if (gpu && (await overBudget(deps.db, deps.three.cfg.capUsd, now()))) throw new HttpError(503, 'three_d_unavailable', OFF);
    return deps.three;
  }

  /** A new avatar also needs some of today's free GPU allowance left (garment models wait for tomorrow instead). */
  async function todayLeft() {
    const t = await three(true);
    if (await overDaily(deps.db, t.cfg.dailyGpuSeconds, now())) throw new HttpError(503, 'three_d_unavailable', FULL_TODAY);
    return t;
  }

  async function ownJob(req: Request): Promise<Job3dDoc> {
    const id = parseId(req.params.id);
    if (!id || !keyMatches3d(deps.jwtSecret, id, req.get('X-Job-Key'))) throw notFound();
    const job = await deps.db.jobs3d.findOne({ _id: id });
    if (!job) throw notFound();
    return job;
  }

  /** Stores and queues the job, or returns the one already made for the same work. */
  async function start(res: Response, kind: Job3dKind, job: Parameters<typeof createOrReuse>[1], inputs: FileIn[], allowance: boolean) {
    const t = await three(kind !== 'fit');
    const d = day(now());
    if (allowance && !(await reserve(deps.db, kind, limit, now()))) throw new HttpError(429, 'busy', BUSY);
    const { job: doc, reused } = await createOrReuse(deps.db, job, inputs, now());
    if (reused && allowance) await giveBack(deps.db, kind, d);
    if (!reused) {
      // If every Redis is down the job still waits in Mongo; the dispatcher adds it again within minutes.
      await t.queue.add(kind, doc._id.toHexString()).catch((e) => console.warn(`3d: queueing ${kind} failed, left for requeue: ${safeError(e)}`));
    }
    res.status(reused ? 200 : 202).json({ ...out(doc), key: jobKey3d(deps.jwtSecret, doc._id) });
    return doc;
  }

  r.get('/status', async (_req, res) => {
    if (!deps.three) return void res.json({ available: false, reason: 'off' });
    if (await overBudget(deps.db, deps.three.cfg.capUsd, now())) return void res.json({ available: false, reason: 'budget' });
    if (await overDaily(deps.db, deps.three.cfg.dailyGpuSeconds, now())) return void res.json({ available: false, reason: 'daily_limit' });
    res.json({ available: true });
  });

  r.post('/warm', requireAuth(deps), limiter(deps, { windowMs: 60_000, limit: 6 }), async (_req, res) => {
    const t = await three(true);
    void t.worker.warm().catch(() => undefined);
    res.status(202).json({ ok: true });
  });

  r.post('/avatars', requireAuth(deps), limiter(deps, { windowMs: 3_600_000, limit: 10 }), upload.single('photo'), async (req, res) => {
    await todayLeft();
    const { heightCm } = parseBody(avatarFields, req.body ?? {});
    const photo = req.file?.buffer;
    const mime = await checkImage(photo, PERSON_LIMITS);
    const userId = req.user!.id;
    await start(
      res,
      'avatar',
      { kind: 'avatar', cacheKey: avatarKey(userId, sha(photo!)), userId, params: heightCm ? { heightCm } : {}, budgetDay: day(now()) },
      [{ name: 'photo', data: photo!, mime }],
      true,
    );
  });

  r.post(
    '/garments/:garmentId',
    requireAuth(deps),
    requireShopRole,
    limiter(deps, { windowMs: 3_600_000, limit: 60 }),
    upload.fields([
      { name: 'back', maxCount: 1 },
      { name: 'side', maxCount: 1 },
    ]),
    async (req, res) => {
      await three(true);
      const id = parseId(req.params.garmentId);
      const g = id ? await deps.db.garments.findOne({ _id: id }) : null;
      if (!g || !g.shopId || !g.ownerId.equals(req.user!.id)) throw notFound();
      if (!g.photoId) throw new HttpError(409, 'no_photo', 'Add a photo of the whole item first, then make its 3D model.');
      const front = await readFile(deps.db, g.photoId);
      if (!front) throw new HttpError(409, 'no_photo', 'Add a photo of the whole item first, then make its 3D model.');
      const inputs: FileIn[] = [{ name: 'front', data: front.data, mime: front.mime }];
      const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
      for (const name of ['back', 'side'] as const) {
        const f = files[name]?.[0];
        if (f) inputs.push({ name, data: f.buffer, mime: await checkImage(f.buffer, CUTOUT_LIMITS) });
      }
      const doc = await start(
        res,
        'garment3d',
        { kind: 'garment3d', cacheKey: garmentKey(g._id, sha(...inputs.map((i) => Buffer.concat([Buffer.from(`${i.name}:`), i.data])))), garmentId: g._id, userId: req.user!.id, params: { spec: g.spec, sizes: g.sizes ?? [] }, budgetDay: day(now()) },
        inputs,
        true,
      );
      await deps.db.garments.updateOne({ _id: g._id }, { $set: { asset3dJobId: doc._id } });
    },
  );

  r.get('/garments/:garmentId', optionalAuth(deps), async (req, res) => {
    const id = parseId(req.params.garmentId);
    const g = id ? await deps.db.garments.findOne({ _id: id }) : null;
    const rackToken = typeof req.query.t === 'string' ? req.query.t : undefined;
    if (!g?.asset3dJobId || !(await canSeeGarment(deps.db, g, { userId: req.user?.id, rackToken }))) throw notFound();
    const job = await deps.db.jobs3d.findOne({ _id: g.asset3dJobId });
    if (!job) throw notFound();
    res.json(out(job));
  });

  r.post('/fits', requireAuth(deps), limiter(deps, { windowMs: 3_600_000, limit: 120 }), async (req, res) => {
    await three(false);
    const body = parseBody(fitBody, req.body);
    const avatarId = parseId(body.avatarId);
    const garmentId = parseId(body.garmentId);
    if (!avatarId || !garmentId || !keyMatches3d(deps.jwtSecret, avatarId, body.avatarKey)) throw notFound();
    const avatar = await deps.db.jobs3d.findOne({ _id: avatarId, kind: 'avatar' });
    if (!avatar || !avatar.userId?.equals(req.user!.id)) throw notFound();
    if (avatar.status !== 'done') throw new HttpError(409, 'avatar_not_ready', 'Your 3D model isn’t ready yet.');
    const g = await deps.db.garments.findOne({ _id: garmentId });
    if (!g?.shopId || !g.asset3dJobId) throw notFound();
    const garmentJob = await deps.db.jobs3d.findOne({ _id: g.asset3dJobId });
    if (garmentJob?.status !== 'done') throw new HttpError(409, 'garment_not_ready', 'This item’s 3D model isn’t ready yet.');
    if (g.sizes?.length && !g.sizes.includes(body.size)) throw new HttpError(400, 'unknown_size', 'This item doesn’t come in that size.');
    await touch(deps.db, avatarId, now());
    await start(
      res,
      'fit',
      { kind: 'fit', cacheKey: fitKey(avatarId, garmentJob._id, body.size), userId: req.user!.id, avatarId, garmentId, garmentJobId: garmentJob._id, size: body.size, params: { size: body.size, spec: g.spec }, budgetDay: day(now()) },
      [],
      false,
    );
  });

  r.get('/jobs/:id', async (req, res) => {
    const job = await ownJob(req);
    if (job.kind !== 'garment3d') await touch(deps.db, job._id, now());
    res.json(out(job));
  });

  r.delete('/avatars/:id', async (req, res) => {
    const job = await ownJob(req);
    if (job.kind !== 'avatar') throw notFound();
    await cancel(deps.db, job._id);
    res.status(204).end();
  });

  r.get('/assets/:id/:name', async (req, res) => {
    const id = parseId(req.params.id);
    const job = id ? await deps.db.jobs3d.findOne({ _id: id, status: 'done' }) : null;
    if (!job) throw notFound();
    const isPublic = job.kind === 'garment3d';
    if (!isPublic && !keyMatches3d(deps.jwtSecret, job._id, req.query.k)) throw notFound();
    const file = job.result?.files.find((f) => f.name === req.params.name);
    const data = file ? await readAsset(deps.db, file.fileId) : null;
    if (!file || !data) throw notFound();
    res.set('Content-Type', file.mime);
    res.set('Cache-Control', isPublic ? 'public, max-age=86400' : 'private, max-age=3600');
    res.send(data);
  });

  return r;
}
