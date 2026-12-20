/**
 * The one way CloFit uses AI pictures and 3D. Tries the configured providers in order, skipping any
 * whose circuit breaker is open, each with its own time limit and concurrency limit, and checks the
 * output before returning it. A `rejected` failure (the photo itself is the problem) stops at once.
 */
import { CircuitBreaker, Semaphore, TimeoutError, withTimeout, type BreakerState } from './resilience.js';
import { ProviderError, type DressRequest, type FailureKind, type Img, type ModelProvider, type TryOnProvider } from './types.js';
import { checkDressed, checkModel } from './validate.js';

export interface ProviderSettings {
  /** Longest one call may take. */
  timeoutMs: number;
  /** Calls at once to this provider, from this server. */
  concurrency: number;
  /** Failures in a row before the provider is skipped, and for how long. */
  breakerThreshold?: number;
  breakerCoolMs?: number;
}

interface Slot<P> {
  provider: P;
  breaker: CircuitBreaker;
  gate: Semaphore;
  timeoutMs: number;
  /** Why it last failed, so a skipped provider still tells why (quota vs down). */
  lastKind?: FailureKind;
}

export interface AiResult {
  out: Img;
  provider: string;
  cost: number;
  /** Providers tried before the one that answered, with why they failed. */
  skipped: { provider: string; kind: FailureKind | 'open' }[];
}

/** Every provider failed or was skipped. `kind` is the most telling reason. */
export class AiUnavailable extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly tried: { provider: string; kind: FailureKind | 'open' }[],
  ) {
    super(message);
  }
}

export interface ProviderHealth {
  name: string;
  task: 'dress' | 'model';
  commercial: boolean;
  state: BreakerState;
  busy: number;
}

function slot<P>(provider: P, s: ProviderSettings): Slot<P> {
  return { provider, breaker: new CircuitBreaker(s.breakerThreshold ?? 3, s.breakerCoolMs ?? 60_000), gate: new Semaphore(Math.max(1, s.concurrency)), timeoutMs: s.timeoutMs };
}

function asProviderError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e instanceof TimeoutError) return new ProviderError('unavailable', e.message, 'timeout');
  return new ProviderError('unavailable', (e as Error)?.message?.slice(0, 200) ?? 'Unknown error', 'error');
}

/** Of several failures, the one that says most about what the shopper should hear. */
function worst(kinds: (FailureKind | 'open')[]): FailureKind {
  if (kinds.includes('quota') && kinds.every((k) => k === 'quota' || k === 'open' || k === 'config')) return 'quota';
  return 'unavailable';
}

export class AiGateway {
  private readonly dressers: Slot<TryOnProvider>[];
  private readonly modellers: Slot<ModelProvider>[];

  constructor(
    dress: { provider: TryOnProvider; settings: ProviderSettings }[],
    model: { provider: ModelProvider; settings: ProviderSettings }[],
  ) {
    this.dressers = dress.map((d) => slot(d.provider, d.settings));
    this.modellers = model.map((m) => slot(m.provider, m.settings));
  }

  get canDress() {
    return this.dressers.length > 0;
  }
  get canModel() {
    return this.modellers.length > 0;
  }

  health(): ProviderHealth[] {
    return [
      ...this.dressers.map((s) => ({ name: s.provider.name, task: 'dress' as const, commercial: s.provider.commercial, state: s.breaker.state(), busy: s.gate.busy })),
      ...this.modellers.map((s) => ({ name: s.provider.name, task: 'model' as const, commercial: s.provider.commercial, state: s.breaker.state(), busy: s.gate.busy })),
    ];
  }

  dress(req: DressRequest, signal?: AbortSignal): Promise<AiResult> {
    return this.first(this.dressers, (p, sig) => p.dress(req, sig), (out) => checkDressed(out, req.person), signal);
  }

  model(cutout: Img, signal?: AbortSignal): Promise<AiResult> {
    return this.first(this.modellers, (p, sig) => p.model(cutout, sig), async (out) => checkModel(out), signal);
  }

  private async first<P extends { name: string; costPerCall: number }>(
    slots: Slot<P>[],
    call: (p: P, signal: AbortSignal) => Promise<Img>,
    check: (out: Img) => Promise<Img>,
    signal?: AbortSignal,
  ): Promise<AiResult> {
    const skipped: AiResult['skipped'] = [];
    const why: (FailureKind | 'open')[] = [];
    if (!slots.length) throw new AiUnavailable('config', 'No AI provider is set up', skipped);
    for (const s of slots) {
      signal?.throwIfAborted();
      if (!s.breaker.tryAcquire()) {
        skipped.push({ provider: s.provider.name, kind: 'open' });
        why.push(s.lastKind ?? 'open');
        continue;
      }
      try {
        const out = await s.gate.run(() => withTimeout(s.timeoutMs, signal, async (sig) => check(await call(s.provider, sig))), signal);
        s.breaker.success();
        return { out, provider: s.provider.name, cost: s.provider.costPerCall, skipped };
      } catch (e) {
        if (signal?.aborted) throw signal.reason ?? e;
        const pe = asProviderError(e);
        if (pe.kind === 'rejected') {
          // The provider worked; the photo is the problem. Not the provider's fault.
          s.breaker.success();
          throw pe;
        }
        s.breaker.failure();
        s.lastKind = pe.kind;
        why.push(pe.kind);
        console.warn(`ai: ${s.provider.name} failed (${pe.kind}${pe.code ? ` ${pe.code}` : ''})`);
        skipped.push({ provider: s.provider.name, kind: pe.kind });
      }
    }
    const kind = worst(why);
    throw new AiUnavailable(kind, kind === 'quota' ? 'The AI allowance is used up' : 'No AI provider could finish', skipped);
  }
}
