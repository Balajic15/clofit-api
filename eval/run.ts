/**
 * Scores readGarment on your hand-labelled clothing photos.
 * Ready when shape is right on at least 54 of 60 and colour looks right on at least 54.
 *
 *   npm run eval            (reads eval/labels.json and eval/photos/)
 *
 * labels.json: [{ "file": "kurta-01.png", "shape": "kurta", "color": "#33407a" }, ...]
 * Use cut-outs (clothing only, no faces), the same as the app sends.
 * Only photos you are allowed to use.
 */
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeminiModel } from '../src/agent/gemini.js';
import { readGarment } from '../src/agent/read-garment.js';
import { deltaE } from '../src/shared/color.js';

interface Label {
  file: string;
  shape: 'shirt' | 'kurta' | 'dress' | 'trousers' | 'not_supported';
  color?: string;
}

/** Colours within this distance read as the same colour on clothes. */
const COLOUR_OK = 15;
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

const dir = fileURLToPath(new URL('.', import.meta.url));
try {
  process.loadEnvFile(join(dir, '../.env'));
} catch {
  // No .env file: use the shell's environment.
}
const labels = JSON.parse(readFileSync(join(dir, 'labels.json'), 'utf8')) as Label[];
const key = process.env.GEMINI_API_KEY;
if (!key) throw new Error('Set GEMINI_API_KEY in .env first');
const model = new GeminiModel(key, process.env.GEMINI_MODEL ?? 'gemini-flash-latest');

let shapeOk = 0;
let colourOk = 0;
const misses: string[] = [];
for (const l of labels) {
  const data = readFileSync(join(dir, 'photos', l.file));
  const out = await readGarment(model, data, MIME[extname(l.file).toLowerCase()] ?? 'image/png');
  const gotShape = 'notSupported' in out ? 'not_supported' : out.shape;
  const sOk = gotShape === l.shape;
  const cOk = 'notSupported' in out ? l.shape === 'not_supported' : !l.color || deltaE(out.baseColor, l.color) <= COLOUR_OK;
  if (sOk) shapeOk++;
  if (cOk) colourOk++;
  if (!sOk || !cOk) misses.push(`${l.file}: wanted ${l.shape} ${l.color ?? ''}, got ${gotShape} ${'notSupported' in out ? '' : out.baseColor}`);
  // Stay inside the free tier's requests-per-minute limit.
  await new Promise((r) => setTimeout(r, 4500));
}

const need = Math.ceil(labels.length * 0.9);
console.log(`Shape right:  ${shapeOk} / ${labels.length}`);
console.log(`Colour right: ${colourOk} / ${labels.length}`);
for (const m of misses) console.log('  ' + m);
console.log(shapeOk >= need && colourOk >= need ? `READY (needs ${need} of ${labels.length} on both)` : `NOT READY (needs ${need} of ${labels.length} on both)`);
process.exitCode = shapeOk >= need && colourOk >= need ? 0 : 1;
