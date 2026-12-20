/**
 * What CloFit needs from an AI service, independent of who provides it. The job worker talks only
 * to these interfaces (through ai/gateway.ts); each provider file adapts one service to them.
 */
import type { GarmentSpec } from '../shared/garment-spec.js';

export interface Img {
  mime: string;
  data: Buffer;
}

/**
 * Why a provider failed. Decides what happens next:
 * - `rejected`: the input itself is the problem (no person found, moderation): no retry, tell the shopper.
 * - `quota`: the provider's allowance or credits are used up: try the next provider, then report "busy".
 * - `unavailable`: down, overloaded, timed out: try the next provider, then retry later.
 * - `bad_output`: it answered with something unusable: counts as a failure, try the next provider.
 * - `config`: our key is wrong or missing: an operator must act; try the next provider.
 */
export type FailureKind = 'rejected' | 'quota' | 'unavailable' | 'bad_output' | 'config';

export class ProviderError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    /** A short, fixed code from the provider (e.g. "PoseError"), safe to log. Never image data. */
    readonly code = '',
  ) {
    super(message);
  }
}

export interface DressRequest {
  person: Img;
  garment: Img;
  /** Missing for a user's own clothes when they didn't say what it is: the AI decides. */
  spec?: GarmentSpec;
}

export interface TryOnProvider {
  readonly name: string;
  /** False for development stand-ins (fake); the status endpoint reports it. */
  readonly commercial: boolean;
  /** US dollars per successful picture, for cost reports (0 when free). */
  readonly costPerCall: number;
  dress(req: DressRequest, signal: AbortSignal): Promise<Img>;
}

export interface ModelProvider {
  readonly name: string;
  readonly commercial: boolean;
  readonly costPerCall: number;
  /** A picture of the dressed person on a plain background in, a GLB 3D model out. */
  model(cutout: Img, signal: AbortSignal): Promise<Img>;
}

/** Which part of the outfit a garment replaces. */
export function garmentCategory(spec: Pick<GarmentSpec, 'shape' | 'length'>): 'tops' | 'bottoms' | 'one-pieces' {
  if (spec.shape === 'trousers') return 'bottoms';
  if (spec.shape === 'dress') return 'one-pieces';
  if (spec.shape === 'kurta' && (spec.length === 'knee' || spec.length === 'ankle')) return 'one-pieces';
  return 'tops';
}
