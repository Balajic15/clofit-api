/**
 * Checks that what a provider sent back is usable before a shopper sees it. A provider that answers
 * with garbage counts as failed, so the gateway tries the next one.
 */
import { createHash } from 'node:crypto';
import { fileTypeFromBuffer } from 'file-type';
import { imageSize } from 'image-size';
import { ProviderError, type Img } from './types.js';

const MAX_PICTURE = 12 * 1024 * 1024;
const MAX_MODEL = 40 * 1024 * 1024;
const MIN_SIDE = 256;

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The dressed picture: a real JPEG/PNG/WebP, a sensible size, portrait-ish, and not the input sent back. */
export async function checkDressed(out: Img, person: Img): Promise<Img> {
  if (!out.data.length || out.data.length > MAX_PICTURE) throw new ProviderError('bad_output', 'The picture is empty or too large', 'size');
  const type = await fileTypeFromBuffer(out.data);
  if (!type || !['image/jpeg', 'image/png', 'image/webp'].includes(type.mime)) throw new ProviderError('bad_output', 'The answer is not a picture', 'type');
  let w = 0;
  let h = 0;
  try {
    ({ width: w = 0, height: h = 0 } = imageSize(out.data));
  } catch {
    throw new ProviderError('bad_output', 'The picture cannot be read', 'decode');
  }
  if (Math.min(w, h) < MIN_SIDE) throw new ProviderError('bad_output', 'The picture is too small', 'small');
  if (w > h * 1.6) throw new ProviderError('bad_output', 'The picture has the wrong shape', 'shape');
  // Seen on 2026-12-20: the demo returned the person's photo unchanged.
  if (sha256(out.data) === sha256(person.data)) throw new ProviderError('bad_output', 'The picture came back unchanged', 'unchanged');
  return { mime: type.mime, data: out.data };
}

/** The 3D model: a binary glTF (GLB) whose header length matches. */
export function checkModel(out: Img): Img {
  const d = out.data;
  if (d.length < 1024 || d.length > MAX_MODEL) throw new ProviderError('bad_output', 'The 3D model is empty or too large', 'size');
  if (d.toString('ascii', 0, 4) !== 'glTF' || d.readUInt32LE(4) !== 2) throw new ProviderError('bad_output', 'The answer is not a 3D model', 'type');
  if (d.readUInt32LE(8) !== d.length) throw new ProviderError('bad_output', 'The 3D model is cut short', 'truncated');
  return { mime: 'model/gltf-binary', data: d };
}
