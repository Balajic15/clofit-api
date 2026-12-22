/**
 * /v1/worker: the GPU worker's side. It reads a job and its inputs, reports progress, and posts the
 * result or the failure. Every request is signed with WORKER_TOKEN over its method, path and exact body
 * (see sign.ts), so this router reads raw bytes and must be mounted before the JSON parser.
 *
 *   GET  /v1/worker/jobs/:id                → {kind, params, inputs: [{name, mime}]}
 *   GET  /v1/worker/jobs/:id/inputs/:name   → bytes. A fit's inputs are its avatar's and garment's
 *                                              results, named "avatar.<file>" and "garment.<file>"
 *   POST /v1/worker/jobs/:id/progress       {stage, progress, timings?}
 *   POST /v1/worker/jobs/:id/result         {meta, gpuSeconds, files: [{name, mime, b64}]}
 *   POST /v1/worker/jobs/:id/fail           {code, message, gpuSeconds}
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { parseId } from '../db.js';
import type { Deps } from '../deps.js';
import { HttpError, notFound } from '../http.js';
import { freshHeader, verifyRequest } from './sign.js';
import { fail, finish, progress, readAsset, type FileIn } from './store.js';
import type { FileRef, Job3dDoc } from './types.js';

const MAX_FILE = 20 * 1024 * 1024;
const NAME = /^[A-Za-z0-9_-]{1,40}$/;

const progressBody = z.object({
  stage: z.string().min(1).max(60),
  progress: z.number().min(0).max(100),
  timings: z.record(z.string(), z.number()).optional(),
});
const resultBody = z.object({
  meta: z.record(z.string(), z.unknown()),
  gpuSeconds: z.number().min(0).max(7200),
  files: z
    .array(z.object({ name: z.string().regex(NAME), mime: z.enum(['model/gltf-binary', 'application/json']), b64: z.string().max(Math.ceil((MAX_FILE * 4) / 3) + 4) }))
    .min(1)
    .max(8),
});
const failBody = z.object({
  code: z.string().regex(/^[a-z_]{1,40}$/),
  message: z.string().min(1).max(300),
  gpuSeconds: z.number().min(0).max(7200),
});

const badResult = (why: string) => new HttpError(400, 'bad_result', why);

function decodeFiles(files: z.infer<typeof resultBody>['files']): FileIn[] {
  const seen = new Set<string>();
  return files.map((f) => {
    if (seen.has(f.name)) throw badResult(`Two files are named ${f.name}`);
    seen.add(f.name);
    const data = Buffer.from(f.b64, 'base64');
    if (data.length === 0 || data.length > MAX_FILE) throw badResult(`${f.name} is empty or over 20 MB`);
    if (f.mime === 'model/gltf-binary' && data.subarray(0, 4).toString('latin1') !== 'glTF') throw badResult(`${f.name} is not a GLB file`);
    if (f.mime === 'application/json') {
      try {
        JSON.parse(data.toString('utf8'));
      } catch {
        throw badResult(`${f.name} is not JSON`);
      }
    }
    return { name: f.name, data, mime: f.mime };
  });
}

export function workerRouter(deps: Deps): Router {
  const r = Router();
  const now = () => new Date();
  // Before reading any body: 3D must be on and the request must carry a fresh signature header, so
  // strangers can't make the API buffer large bodies. Only results may be large.
  r.use((req: Request, _res: Response, next: NextFunction) => {
    if (!deps.three) return next(notFound());
    if (!freshHeader(req.get('Authorization'))) return next(new HttpError(401, 'unauthorized', 'Not signed'));
    next();
  });
  const big = express.raw({ type: () => true, limit: '45mb' });
  const small = express.raw({ type: () => true, limit: '64kb' });
  r.use((req: Request, res: Response, next: NextFunction) => (req.method === 'POST' && /\/result$/.test(req.path) ? big : small)(req, res, next));

  // Only the worker, and only with a fresh signature over this exact request.
  r.use((req: Request, _res: Response, next: NextFunction) => {
    if (!deps.three) return next(notFound());
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyRequest(deps.three.cfg.workerToken, req.method, req.originalUrl, body, req.get('Authorization'))) {
      return next(new HttpError(401, 'unauthorized', 'Not signed'));
    }
    next();
  });

  const json = <T>(schema: z.ZodType<T>, req: Request): T => {
    let raw: unknown;
    try {
      raw = JSON.parse((req.body as Buffer).toString('utf8'));
    } catch {
      throw new HttpError(400, 'bad_request', 'Body is not JSON');
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, 'bad_request', parsed.error.issues[0]?.message ?? 'Invalid body');
    return parsed.data;
  };

  async function liveJob(req: Request): Promise<Job3dDoc> {
    const id = parseId(req.params.id);
    const job = id ? await deps.db.jobs3d.findOne({ _id: id }) : null;
    if (!job) throw notFound();
    if (job.status !== 'queued' && job.status !== 'running') throw new HttpError(410, 'gone', 'This job was cancelled or has ended');
    return job;
  }

  /** A job's own inputs, plus, for a fit, the finished avatar's and garment's files. */
  async function inputsOf(job: Job3dDoc): Promise<FileRef[]> {
    const refs = [...job.inputs];
    if (job.kind === 'fit') {
      for (const [prefix, id] of [
        ['avatar', job.avatarId],
        ['garment', job.garmentJobId],
      ] as const) {
        const src = id ? await deps.db.jobs3d.findOne({ _id: id, status: 'done' }) : null;
        if (!src) throw new HttpError(410, 'gone', `The ${prefix} this fit needs is gone`);
        for (const f of src.result?.files ?? []) refs.push({ ...f, name: `${prefix}.${f.name}` });
      }
    }
    return refs;
  }

  r.get('/jobs/:id', async (req, res) => {
    const job = await liveJob(req);
    res.json({ kind: job.kind, params: job.params, inputs: (await inputsOf(job)).map((f) => ({ name: f.name, mime: f.mime })) });
  });

  r.get('/jobs/:id/inputs/:name', async (req, res) => {
    const job = await liveJob(req);
    const ref = (await inputsOf(job)).find((f) => f.name === req.params.name);
    const data = ref ? await readAsset(deps.db, ref.fileId) : null;
    if (!ref || !data) throw notFound();
    res.set('Content-Type', ref.mime);
    res.send(data);
  });

  r.post('/jobs/:id/progress', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const body = json(progressBody, req);
    const out = await progress(deps.db, id, body, now());
    if (out === 'gone') throw new HttpError(410, 'gone', 'This job was cancelled or has ended');
    res.json({ ok: true });
  });

  r.post('/jobs/:id/result', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const body = json(resultBody, req);
    const files = decodeFiles(body.files);
    const out = await finish(deps.db, id, files, body.meta, body.gpuSeconds, now(), deps.three!.cfg);
    if (out === 'gone') throw new HttpError(410, 'gone', 'This job was cancelled or has ended');
    res.json({ result: out });
  });

  r.post('/jobs/:id/fail', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw notFound();
    const body = json(failBody, req);
    const out = await fail(deps.db, id, { code: body.code, message: body.message }, body.gpuSeconds, now(), deps.three!.cfg);
    if (out === 'gone') throw new HttpError(410, 'gone', 'This job was cancelled or has ended');
    res.json({ result: out });
  });

  return r;
}
