/**
 * /v1/tryon: start a try-on job, follow it, fetch its result, make the 3D model from it, cancel it.
 * Every AI call happens on the server, in the background worker; the browser only uploads and polls.
 *
 *   POST   /v1/tryon/jobs                 multipart "person" + garmentId (+ token) | "garment" + spec → 202 job
 *   GET    /v1/tryon/jobs/:id             X-Job-Key → job (status, stage, queue position, error, result url)
 *   GET    /v1/tryon/jobs/:id/result      X-Job-Key → the picture or GLB
 *   POST   /v1/tryon/jobs/:id/model       X-Job-Key of a finished dress job, multipart "cutout" → 202 model job
 *   DELETE /v1/tryon/jobs/:id             X-Job-Key → cancels and deletes the job and its pictures now
 *   GET    /v1/tryon/status               which AI steps are available right now
 */
import { Router, type Request } from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { optionalAuth } from '../auth/auth.js';
import { parseId, type TryOnJobDoc } from '../db.js';
import type { Deps } from '../deps.js';
import { canSeeGarment } from '../garments/fabrics.js';
import { HttpError, notFound, parseBody } from '../http.js';
import { PERSON_LIMITS, checkImage } from '../images.js';
import { limiter } from '../limits.js';
import { garmentSpecSchema, type GarmentSpec } from '../shared/garment-spec.js';
import { JOB_MAX_MS, TABLET_IDLE_MS, day, dropFile, dropInputs, getFile, giveBack, idemHash, jobKey, jobView, keyMatches, putFile, reserve } from './store.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PERSON_LIMITS.maxBytes, files: 2, fields: 5 } });
const dressFields = z.object({
  garmentId: z.string().min(1).max(40).optional(),
  token: z.string().min(1).max(100).optional(),
  spec: z.string().max(2000).optional(),
  tablet: z.enum(['0', '1']).optional(),
});
const IDEM = /^[A-Za-z0-9_-]{16,100}$/;
const BUSY = 'Today’s AI try-ons are used up. Please try again tomorrow.';

export function jobsRouter(deps: Deps): Router {
  const r = Router();
  const limit = deps.aiDailyLimit ?? 60;
  const now = () => new Date();

  /** The job named in the URL, if the request carries its key. Unknown and wrong key look the same. */
  async function ownJob(req: Request): Promise<TryOnJobDoc> {
    const id = parseId(req.params.id);
    if (!id || !keyMatches(deps.jwtSecret, id, req.get('X-Job-Key'))) throw notFound();
    const job = await deps.db.tryonJobs.findOne({ _id: id });
    if (!job) throw notFound();
    return job;
  }

  /** A tablet's job lives 90 s past the last time the tablet asked about it. */
  async function touch(job: TryOnJobDoc) {
    if (!job.tablet) return job;
    const expireAt = new Date(Date.now() + TABLET_IDLE_MS);
    await deps.db.tryonJobs.updateOne({ _id: job._id }, { $set: { expireAt } });
    return { ...job, expireAt };
  }

  async function created(res: import('express').Response, job: TryOnJobDoc, status = 202) {
    res.status(status).json({ ...(await jobView(deps.db, job)), key: jobKey(deps.jwtSecret, job._id) });
  }

  r.get('/status', (_req, res) => {
    const ai = deps.ai;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      dress: !!ai?.canDress,
      model: !!ai?.canModel,
      providers: (ai?.health() ?? []).map((p) => ({ name: p.name, task: p.task, state: p.state, commercial: p.commercial })),
    });
  });

  r.post(
    '/jobs',
    limiter(deps, { windowMs: 60 * 60 * 1000, limit: 12 }),
    optionalAuth(deps),
    upload.fields([
      { name: 'person', maxCount: 1 },
      { name: 'garment', maxCount: 1 },
    ]),
    async (req, res) => {
      if (!deps.ai?.canDress) throw new HttpError(503, 'tryon_off', 'Try-on is switched off right now.');
      const body = parseBody(dressFields, req.body ?? {});
      const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
      const person = files['person']?.[0];
      const personMime = await checkImage(person?.buffer, PERSON_LIMITS);

      const idem = req.get('Idempotency-Key');
      if (idem !== undefined && !IDEM.test(idem)) throw new HttpError(400, 'bad_request', 'Bad Idempotency-Key');
      const idemH = idem ? idemHash(idem) : undefined;
      if (idemH) {
        const same = await deps.db.tryonJobs.findOne({ idemHash: idemH });
        if (same) return created(res, same, 200);
      }

      // Check the garment now, so a wrong code fails at once instead of in the background.
      const own = files['garment']?.[0];
      let input: TryOnJobDoc['input'] = {};
      let ownGarment: { mime: string; data: Buffer } | undefined;
      if (own) {
        if (!req.user) throw new HttpError(401, 'unauthorized', 'Please log in');
        ownGarment = { mime: await checkImage(own.buffer, PERSON_LIMITS), data: own.buffer };
        // The garment's details are optional for your own clothes: without them the AI decides
        // which part of the outfit the garment replaces.
        if (body.spec !== undefined && body.spec !== '') {
          let raw: unknown;
          try {
            raw = JSON.parse(body.spec);
          } catch {
            throw new HttpError(400, 'bad_request', 'Field "spec" must be JSON');
          }
          input.spec = parseBody(garmentSpecSchema, raw) as GarmentSpec;
        }
      } else {
        const id = parseId(body.garmentId);
        const g = id ? await deps.db.garments.findOne({ _id: id }) : null;
        if (!g?.photoId || !(await canSeeGarment(deps.db, g, { userId: req.user?.id, rackToken: body.token }))) throw notFound();
        input.garmentId = g._id;
      }

      const t = now();
      if (!(await reserve(deps.db, 'dress', limit, t))) throw new HttpError(503, 'tryon_busy', BUSY);
      const tablet = body.tablet === '1';
      const _id = new ObjectId();
      try {
        input.personId = await putFile(deps.db, person!.buffer, personMime, t);
        if (ownGarment) input.garmentFileId = await putFile(deps.db, ownGarment.data, ownGarment.mime, t);
        const job: TryOnJobDoc = {
          _id,
          kind: 'dress',
          status: 'queued',
          stage: 'waiting',
          ...(req.user ? { userId: req.user.id } : {}),
          tablet,
          ...(idemH ? { idemHash: idemH } : {}),
          input,
          attempts: 0,
          maxAttempts: 3,
          runAfter: t,
          budgetDay: day(t),
          createdAt: t,
          updatedAt: t,
          expireAt: new Date(t.getTime() + (tablet ? TABLET_IDLE_MS : JOB_MAX_MS)),
        };
        await deps.db.tryonJobs.insertOne(job);
        deps.worker?.kick();
        return created(res, job);
      } catch (e) {
        await dropInputs(deps.db, { input });
        await giveBack(deps.db, 'dress', day(t));
        // Two taps at once with the same key: return the job the other one made.
        if ((e as { code?: number }).code === 11000 && idemH) {
          const same = await deps.db.tryonJobs.findOne({ idemHash: idemH });
          if (same) return created(res, same, 200);
        }
        throw e;
      }
    },
  );

  r.get('/jobs/:id', async (req, res) => {
    const job = await touch(await ownJob(req));
    res.setHeader('Cache-Control', 'no-store');
    res.json(await jobView(deps.db, job));
  });

  r.get('/jobs/:id/result', async (req, res) => {
    const job = await touch(await ownJob(req));
    if (job.status !== 'done' || !job.result) throw new HttpError(409, 'not_ready', 'Not ready yet');
    const file = await getFile(deps.db, job.result.fileId);
    if (!file) throw notFound();
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(file.data);
  });

  // The 3D model is made only from a picture CloFit itself dressed, once per dressed picture.
  r.post('/jobs/:id/model', limiter(deps, { windowMs: 60 * 60 * 1000, limit: 12 }), upload.single('cutout'), async (req, res) => {
    if (!deps.ai?.canModel) throw new HttpError(503, 'tryon_off', '3D is switched off right now.');
    const parent = await ownJob(req);
    if (parent.kind !== 'dress' || parent.status !== 'done') throw new HttpError(409, 'not_ready', 'Dress the photo first');
    const existing = await deps.db.tryonJobs.findOne({ parentId: parent._id });
    // A failed 3D attempt may be tried again; any other existing one is returned as it is.
    if (existing && existing.status === 'failed') {
      await deps.db.tryonJobs.deleteOne({ _id: existing._id, status: 'failed' });
      await dropInputs(deps.db, existing);
    } else if (existing) return created(res, existing, 200);
    const mime = await checkImage(req.file?.buffer, PERSON_LIMITS);
    const t = now();
    if (!(await reserve(deps.db, 'model', limit, t))) throw new HttpError(503, 'tryon_busy', BUSY);
    let cutoutId: ObjectId | undefined;
    try {
      cutoutId = await putFile(deps.db, req.file!.buffer, mime, t);
      const job: TryOnJobDoc = {
        _id: new ObjectId(),
        kind: 'model',
        status: 'queued',
        stage: 'waiting',
        ...(parent.userId ? { userId: parent.userId } : {}),
        tablet: parent.tablet,
        parentId: parent._id,
        input: { cutoutId },
        attempts: 0,
        maxAttempts: 3,
        runAfter: t,
        budgetDay: day(t),
        createdAt: t,
        updatedAt: t,
        expireAt: new Date(t.getTime() + (parent.tablet ? TABLET_IDLE_MS : JOB_MAX_MS)),
      };
      await deps.db.tryonJobs.insertOne(job);
      deps.worker?.kick();
      return created(res, job);
    } catch (e) {
      await dropFile(deps.db, cutoutId);
      await giveBack(deps.db, 'model', day(t));
      if ((e as { code?: number }).code === 11000) {
        const same = await deps.db.tryonJobs.findOne({ parentId: parent._id });
        if (same) return created(res, same, 200);
      }
      throw e;
    }
  });

  // "Forget my photo": cancels the job if it is still going and deletes everything about it now.
  r.delete('/jobs/:id', async (req, res) => {
    const job = await ownJob(req);
    const r1 = await deps.db.tryonJobs.findOneAndDelete({ _id: job._id });
    if (r1) {
      deps.worker?.abortLocal(job._id.toHexString());
      await dropInputs(deps.db, r1);
      await dropFile(deps.db, r1.result?.fileId);
      if (r1.status === 'queued' || r1.status === 'running') await giveBack(deps.db, r1.kind, r1.budgetDay);
    }
    res.status(204).end();
  });

  return r;
}
