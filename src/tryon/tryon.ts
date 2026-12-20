import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { AiUnavailableError } from '../agent/model.js';
import { optionalAuth } from '../auth/auth.js';
import { parseId } from '../db.js';
import type { Deps } from '../deps.js';
import { canSeeGarment, readFile } from '../garments/fabrics.js';
import { HttpError, notFound, parseBody } from '../http.js';
import { PERSON_LIMITS, checkImage } from '../images.js';
import { limiter } from '../limits.js';
import { garmentSpecSchema, type GarmentSpec } from '../shared/garment-spec.js';
import { HfQuotaError } from './hf.js';

export const VIEWS = ['front', 'front-left', 'left', 'back-left', 'back', 'back-right', 'right', 'front-right'] as const;
export type View = (typeof VIEWS)[number];

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PERSON_LIMITS.maxBytes, files: 2, fields: 4 } });
const fields = z.object({
  garmentId: z.string().min(1).max(40),
  token: z.string().min(1).max(100).optional(),
  view: z.enum(VIEWS).default('front'),
});

const VIEW_WORDS: Record<View, string> = {
  front: 'facing the camera',
  'front-left': 'turned partly to one side, about 45 degrees',
  left: 'turned side-on to the camera',
  'back-left': 'turned mostly away from the camera, about 135 degrees',
  back: 'with their back to the camera',
  'back-right': 'turned mostly away from the camera, about 135 degrees',
  right: 'turned side-on to the camera',
  'front-right': 'turned partly to one side, about 45 degrees',
};

const SLEEVE_WORDS = { none: 'sleeveless', short: 'short sleeves', elbow: 'elbow-length sleeves', full: 'full-length sleeves' } as const;
const LENGTH_WORDS = { waist: 'waist length', hip: 'hip length', knee: 'knee length', ankle: 'ankle length' } as const;

/** What the AI is asked to do. Pure, so it can be tested. */
export function dressPrompt(spec: GarmentSpec, view: View, opts: { garmentIsPhoto: boolean; hasReference: boolean }): string {
  const what =
    spec.shape === 'trousers'
      ? `${spec.leg === 'wide' ? 'wide-leg' : 'straight'} trousers`
      : `a ${spec.shape} with ${SLEEVE_WORDS[spec.sleeve as keyof typeof SLEEVE_WORDS] ?? spec.sleeve}, ${LENGTH_WORDS[spec.length as keyof typeof LENGTH_WORDS] ?? spec.length}`;
  const replaces =
    spec.shape === 'trousers'
      ? 'Replace only what they wear on their legs; keep their top as it is.'
      : spec.shape === 'dress'
        ? 'Replace their outfit with this dress.'
        : 'Replace only their top; keep what they wear on their legs as it is.';
  return [
    'Virtual try-on. The first image is a photo of a person. ',
    opts.garmentIsPhoto
      ? `The second image is a product photo of the garment: ${what}, main colour ${spec.baseColor}.`
      : `The second image is a sample of the garment's fabric. The garment is ${what}, main colour ${spec.baseColor}, made entirely of this fabric.`,
    opts.hasReference ? ' The third image shows the same person already wearing this garment from the front: keep the garment exactly the same as there.' : '',
    `\n\nDress the person in this garment. ${replaces}`,
    ` In the photo the person is ${VIEW_WORDS[view]}; show the garment from that same angle as it really looks from there`,
    view.startsWith('back') || view === 'left' || view === 'right'
      ? ', continuing the same fabric, colour, print and embroidery style around the sides and back.'
      : '.',
    ' Keep the same fabric texture, colour, pattern, neckline, sleeves and length. Make it drape and fold naturally on their body and pose,',
    ' lit like the rest of the photo.',
    "\n\nKeep everything else exactly as in the person's photo: their face, hair, skin, body shape, pose, hands, background, framing and camera angle.",
    ' Do not add people, text or logos. Photorealistic. Return only the edited photo.',
  ].join('');
}

/** Counts try-on pictures per day, for the whole server, to cap what Google charges. */
export class DailyBudget {
  private day = '';
  private used = 0;
  constructor(readonly limit: number, private now = () => new Date()) {}
  take(): boolean {
    const d = this.now().toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.used = 0;
    }
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }
  giveBack() {
    if (this.used > 0) this.used--;
  }
}

export function tryOnRouter(deps: Deps): Router {
  const r = Router();
  const budget = new DailyBudget(deps.tryOnDailyLimit ?? 240);

  // ---- The 360° look through CloFit's Hugging Face account (only when the phone's own allowance is used up) ----
  const hfBudget = new DailyBudget(deps.hfDailyLimit ?? 60);
  const hfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PERSON_LIMITS.maxBytes, files: 2, fields: 3 } });
  const hfFields = z.object({ garmentId: z.string().min(1).max(40).optional(), token: z.string().min(1).max(100).optional() });
  const hfCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!deps.hf) throw new HttpError(503, 'tryon_off', 'Today’s free AI try-ons are used up. Please try again tomorrow.');
    if (!hfBudget.take()) throw new HttpError(503, 'tryon_busy', 'Today’s free AI try-ons are used up. Please try again tomorrow.');
    try {
      return await fn();
    } catch (e) {
      hfBudget.giveBack();
      if (e instanceof HfQuotaError) throw new HttpError(503, 'tryon_busy', 'Today’s free AI try-ons are used up. Please try again tomorrow.');
      console.error('tryon/hf:', (e as Error).message?.slice(0, 200));
      throw new HttpError(502, 'tryon_failed', 'The AI demo could not finish. Please try again.');
    }
  };
  const send = (res: import('express').Response, out: { mime: string; data: Buffer }) => {
    res.setHeader('Content-Type', out.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(out.data);
  };

  // multipart "person" + either garmentId (+ token, the shop's code) or, for a logged-in user's own
  // cloth, "garment" (its cut-out) + "spec" (JSON): the photo dressed by FASHN. Nothing is stored.
  r.post('/hf/dress', limiter(deps, { windowMs: 60 * 60 * 1000, limit: 12 }), optionalAuth(deps), hfUpload.fields([{ name: 'person', maxCount: 1 }, { name: 'garment', maxCount: 1 }]), async (req, res) => {
    const body = parseBody(hfFields.extend({ spec: z.string().max(2000).optional() }), req.body ?? {});
    const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
    const person = files['person']?.[0];
    const mime = await checkImage(person?.buffer, PERSON_LIMITS);
    let garment: { mime: string; data: Buffer } | null;
    let spec: GarmentSpec;
    const own = files['garment']?.[0];
    if (own) {
      if (!req.user) throw new HttpError(401, 'unauthorized', 'Please log in');
      garment = { mime: await checkImage(own.buffer, PERSON_LIMITS), data: own.buffer };
      let raw: unknown;
      try {
        raw = JSON.parse(body.spec ?? '');
      } catch {
        throw new HttpError(400, 'bad_request', 'Field "spec" must be JSON');
      }
      spec = parseBody(garmentSpecSchema, raw);
    } else {
      const id = parseId(body.garmentId);
      const g = id ? await deps.db.garments.findOne({ _id: id }) : null;
      if (!g?.photoId || !(await canSeeGarment(deps.db, g, { userId: req.user?.id, rackToken: body.token }))) throw notFound();
      garment = await readFile(deps.db, g.photoId);
      spec = g.spec;
    }
    if (!garment) throw notFound();
    send(res, await hfCall(() => deps.hf!.dress({ mime, data: person!.buffer }, garment, spec)));
  });

  // multipart "cutout" (the dressed person on a clear background): a 3D model (GLB). Nothing is stored.
  r.post('/hf/model', limiter(deps, { windowMs: 60 * 60 * 1000, limit: 12 }), hfUpload.single('cutout'), async (req, res) => {
    const mime = await checkImage(req.file?.buffer, PERSON_LIMITS);
    send(res, await hfCall(() => deps.hf!.model({ mime, data: req.file!.buffer })));
  });

  // multipart: "person" = the shopper's photo, "reference" (optional) = the dressed front view,
  // fields garmentId, token (a shop's rack code) and view. Nothing is stored.
  // One full turn is 8 pictures, so 48 an hour is six turns.
  r.post('/dress', limiter(deps, { windowMs: 60 * 60 * 1000, limit: 48 }), optionalAuth(deps), upload.fields([{ name: 'person', maxCount: 1 }, { name: 'reference', maxCount: 1 }]), async (req, res) => {
    const body = parseBody(fields, req.body ?? {});
    const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
    const person = files['person']?.[0];
    const reference = files['reference']?.[0];
    const personMime = await checkImage(person?.buffer, PERSON_LIMITS);
    const referenceMime = reference ? await checkImage(reference.buffer, PERSON_LIMITS) : undefined;

    const id = parseId(body.garmentId);
    const g = id ? await deps.db.garments.findOne({ _id: id }) : null;
    if (!g || !(await canSeeGarment(deps.db, g, { userId: req.user?.id, rackToken: body.token }))) throw notFound();
    if (!deps.model.dress) throw new HttpError(503, 'tryon_off', 'Realistic try-on is not switched on yet.');

    const garment = (g.photoId ? await readFile(deps.db, g.photoId) : null) ?? (await readFile(deps.db, g.fabricId));
    if (!garment) throw notFound();

    if (!budget.take()) throw new HttpError(503, 'tryon_busy', 'Realistic try-on has reached today’s limit. Please try again tomorrow.');
    try {
      const out = await deps.model.dress({
        prompt: dressPrompt(g.spec, body.view, { garmentIsPhoto: !!g.photoId, hasReference: !!reference }),
        person: { mime: personMime, data: person!.buffer },
        garment,
        ...(reference && referenceMime ? { reference: { mime: referenceMime, data: reference.buffer } } : {}),
      });
      res.setHeader('Content-Type', out.mime);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(out.data);
    } catch (e) {
      budget.giveBack();
      if (e instanceof AiUnavailableError) throw new HttpError(503, 'tryon_off', 'Realistic try-on is not switched on yet.');
      console.error('tryon: the picture could not be made', (e as Error).message?.slice(0, 200));
      throw new HttpError(502, 'tryon_failed', 'This view could not be made. Please try again.');
    }
  });
  return r;
}
