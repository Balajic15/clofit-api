/**
 * Photoroom Virtual Try-On (https://docs.photoroom.com/image-editing-api-plus-plan/virtual-try-on):
 * POST https://image-api.photoroom.com/v2/edit, multipart, `x-api-key`, answers with the picture.
 * Needs the Plus API plan; US$0.10 per call (read 2026-12-20). A key starting with `sandbox_` is free
 * (100 a day) but watermarks every picture, so config.ts refuses it in production.
 *
 * Settings, checked against real calls on 2026-12-20: by default Photoroom makes a NEW photo of a
 * similar-looking model in a new pose and scene. To dress the shopper's own photo we send that photo
 * as both the model and the scene, keep the background and framing, and say so in the prompt (as in
 * Photoroom's own try-on tutorial). With these, the same person, pose and background came back with
 * only the clothes changed. It is still generative: small changes to the face or hands are possible.
 *
 * Privacy: Photoroom states that it doesn't save the images processed through its API.
 */
import type { GarmentSpec } from '../../shared/garment-spec.js';
import { ProviderError, garmentCategory, type Img, type TryOnProvider } from '../types.js';

const URL = 'https://image-api.photoroom.com/v2/edit';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

function ext(mime: string): string {
  return mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
}

/** What to change, worded so that everything else stays as it is. */
export function photoroomPrompt(spec?: Pick<GarmentSpec, 'shape' | 'length'>): string {
  const part = spec ? garmentCategory(spec) : null;
  const what =
    part === 'bottoms'
      ? 'Change only the lower-body clothing to the garment shown; keep the upper-body clothing as it is.'
      : part === 'tops'
        ? 'Change only the upper-body clothing to the garment shown; keep the lower-body clothing as it is.'
        : part === 'one-pieces'
          ? 'Change only the outfit to the garment shown.'
          : 'Change only the clothing that the garment shown replaces; keep the rest of the outfit as it is.';
  return `Preserve the original person's face, identity, body shape, pose, background and framing. Show the whole body from head to feet exactly as in the original photo: do not crop, zoom, re-pose or change the camera angle. ${what} Keep the garment's colours, pattern and details exactly.`;
}

/** Turns Photoroom's error answer into what CloFit does next. Its messages hold no image data. */
export async function photoroomFailure(res: Response): Promise<ProviderError> {
  let message = '';
  try {
    const body = (await res.json()) as { error?: { message?: string }; message?: string; detail?: string };
    message = body.error?.message ?? body.message ?? body.detail ?? '';
  } catch {
    // Not JSON.
  }
  const text = `Photoroom answered ${res.status}${message ? `: ${message.slice(0, 160)}` : ''}`;
  // 401 also means the credit balance reached zero, per Photoroom's troubleshooting page.
  if (res.status === 401 || res.status === 403) return new ProviderError('config', text, String(res.status));
  if (res.status === 402) return new ProviderError('quota', text, '402');
  if (res.status === 429) return new ProviderError('unavailable', text, '429');
  if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) return new ProviderError('rejected', text, String(res.status));
  return new ProviderError('unavailable', text, String(res.status));
}

export function photoroomTryOn(apiKey: string, opts: { costPerCall?: number; fetchFn?: Fetch } = {}): TryOnProvider {
  const fetchFn = opts.fetchFn ?? ((u, i) => fetch(u, i));
  return {
    name: 'photoroom',
    commercial: true,
    costPerCall: opts.costPerCall ?? 0.1,
    async dress({ person, garment, spec }, signal) {
      const f = new FormData();
      f.append('imageFile', new Blob([new Uint8Array(garment.data)], { type: garment.mime }), `garment.${ext(garment.mime)}`);
      const me = new Blob([new Uint8Array(person.data)], { type: person.mime });
      f.append('virtualModel.mode', 'ai.auto');
      f.append('virtualModel.model.custom.imageFile', me, `person.${ext(person.mime)}`);
      f.append('virtualModel.scene.custom.imageFile', me, `scene.${ext(person.mime)}`);
      f.append('virtualModel.prompt', photoroomPrompt(spec));
      f.append('removeBackground', 'false');
      f.append('referenceBox', 'originalImage');
      f.append('export.format', 'jpeg');
      const res = await fetchFn(URL, { method: 'POST', headers: { 'x-api-key': apiKey, Accept: 'image/*' }, body: f, signal });
      if (!res.ok) throw await photoroomFailure(res);
      const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
      if (!mime.startsWith('image/')) throw new ProviderError('bad_output', `Photoroom sent ${mime || 'no type'} instead of a picture`, 'type');
      return { mime, data: Buffer.from(await res.arrayBuffer()) };
    },
  };
}
