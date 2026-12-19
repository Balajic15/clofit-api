// The garment details the mirror needs. Kept identical to
// web/src/app/shared/garment-spec.ts (a test checks the two match).
import { z } from 'zod';

export const SHAPES = ['shirt', 'kurta', 'dress', 'trousers'] as const;
export const SLEEVES = ['none', 'short', 'elbow', 'full'] as const;
export const LENGTHS = ['waist', 'hip', 'knee', 'ankle'] as const;
export const LEGS = ['straight', 'wide'] as const;
export const SURFACES = ['plain', 'pattern', 'graphic'] as const;
export const UNSURE_FIELDS = ['shape', 'sleeve', 'length'] as const;

export type Shape = (typeof SHAPES)[number];
export type Sleeve = (typeof SLEEVES)[number];
export type Length = (typeof LENGTHS)[number];

export const garmentSpecSchema = z
  .object({
    shape: z.enum(SHAPES),
    sleeve: z.enum(SLEEVES),
    length: z.enum(LENGTHS),
    leg: z.enum(LEGS).optional(),
    baseColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    surface: z.enum(SURFACES),
    confidence: z.number().min(0).max(1),
    unsure: z.array(z.enum(UNSURE_FIELDS)).max(3),
  })
  .strict();

export type GarmentSpec = z.infer<typeof garmentSpecSchema>;

/** What each base shape's Lens can show (see "3D clothes" in the build plan). */
export const SHAPE_OPTIONS: Record<Shape, { sleeves: Sleeve[]; lengths: Length[] }> = {
  shirt: { sleeves: ['short', 'full'], lengths: ['hip'] },
  kurta: { sleeves: ['short', 'elbow', 'full'], lengths: ['hip', 'knee'] },
  dress: { sleeves: ['none', 'short'], lengths: ['knee', 'ankle'] },
  trousers: { sleeves: ['none'], lengths: ['ankle'] },
};

function closest<T extends string>(order: readonly T[], allowed: T[], value: T): T {
  if (allowed.includes(value)) return value;
  const at = order.indexOf(value);
  return allowed.reduce((best, cur) =>
    Math.abs(order.indexOf(cur) - at) < Math.abs(order.indexOf(best) - at) ? cur : best,
  );
}

/**
 * Moves sleeve and length to the nearest option the shape's Lens supports.
 * A field that had to move is added to `unsure`, so the user is asked.
 */
export function fitToShape(spec: GarmentSpec): GarmentSpec {
  const opts = SHAPE_OPTIONS[spec.shape];
  const sleeve = closest(SLEEVES, opts.sleeves, spec.sleeve);
  const length = closest(LENGTHS, opts.lengths, spec.length);
  const unsure = new Set(spec.unsure);
  // Trousers have one sleeve and length value, so a change there is not a doubt.
  if (sleeve !== spec.sleeve && spec.shape !== 'trousers') unsure.add('sleeve');
  if (length !== spec.length && opts.lengths.length > 1) unsure.add('length');
  const out: GarmentSpec = { ...spec, sleeve, length, unsure: [...unsure] };
  if (spec.shape === 'trousers') out.leg = spec.leg ?? 'straight';
  else delete out.leg;
  return out;
}

/** Below 0.7 confidence, or anything unsure: show the choices before the mirror opens. */
export function needsConfirmation(spec: GarmentSpec): boolean {
  return spec.confidence < 0.7 || spec.unsure.length > 0;
}
