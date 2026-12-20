/**
 * Offline stand-ins for local demos and tests: no network, no cost. The "dressed" picture is the
 * garment picture (it is a real image, so it passes the output checks); the 3D model is a tiny
 * valid GLB. Never listed in production (config refuses it there).
 */
import type { Img, ModelProvider, TryOnProvider } from '../types.js';

/** A minimal binary glTF 2.0 with an empty scene, padded past the 1 KB sanity minimum. */
export function tinyGlb(): Buffer {
  let json = JSON.stringify({ asset: { version: '2.0', generator: 'clofit-fake' }, scenes: [{ nodes: [] }], scene: 0 });
  json = json.padEnd(Math.ceil((json.length + 1100) / 4) * 4, ' ');
  const chunk = Buffer.from(json, 'utf8');
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + chunk.length, 8);
  const ch = Buffer.alloc(8);
  ch.writeUInt32LE(chunk.length, 0);
  ch.write('JSON', 4, 'ascii');
  return Buffer.concat([header, ch, chunk]);
}

export function fakeTryOn(delayMs = 300): TryOnProvider {
  return {
    name: 'fake',
    commercial: false,
    costPerCall: 0,
    async dress(req, signal): Promise<Img> {
      await new Promise((r) => setTimeout(r, delayMs));
      signal.throwIfAborted();
      return req.garment;
    },
  };
}

export function fakeModel(delayMs = 300): ModelProvider {
  return {
    name: 'fake',
    commercial: false,
    costPerCall: 0,
    async model(_cutout, signal): Promise<Img> {
      await new Promise((r) => setTimeout(r, delayMs));
      signal.throwIfAborted();
      return { mime: 'model/gltf-binary', data: tinyGlb() };
    },
  };
}
