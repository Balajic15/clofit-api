import { fileTypeFromBuffer } from 'file-type';
import { imageSize } from 'image-size';
import { HttpError } from './http.js';

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/**
 * Checks the file's own bytes, never its name or the type the client claims.
 * Returns the real image type.
 */
export async function checkImage(
  buf: Buffer | undefined,
  limits: { maxBytes: number; maxSide: number },
): Promise<ImageType> {
  if (!buf || buf.length === 0) throw new HttpError(400, 'no_image', 'No picture was sent');
  if (buf.length > limits.maxBytes) throw new HttpError(413, 'too_large', `Picture must be under ${Math.round(limits.maxBytes / 1024)} KB`);
  const type = await fileTypeFromBuffer(buf);
  if (!type || !(IMAGE_TYPES as readonly string[]).includes(type.mime)) {
    throw new HttpError(415, 'not_an_image', 'This file is not a PNG, JPEG or WebP picture');
  }
  let size: { width?: number; height?: number };
  try {
    size = imageSize(buf);
  } catch {
    throw new HttpError(415, 'not_an_image', 'This picture could not be read');
  }
  if (!size.width || !size.height) throw new HttpError(415, 'not_an_image', 'This picture could not be read');
  if (size.width > limits.maxSide || size.height > limits.maxSide) {
    throw new HttpError(413, 'too_large', `Picture must be at most ${limits.maxSide} × ${limits.maxSide}`);
  }
  return type.mime as ImageType;
}

/** Fabric pictures: at most 512 × 512 and 150 KB. */
export const FABRIC_LIMITS = { maxBytes: 150 * 1024, maxSide: 512 };
/** A shopper's photo for try-on: sent to the image AI, never stored. */
export const PERSON_LIMITS = { maxBytes: 1536 * 1024, maxSide: 1600 };
/** Clothing cut-outs sent to the agent: never stored. */
export const CUTOUT_LIMITS = { maxBytes: 1536 * 1024, maxSide: 1600 };
