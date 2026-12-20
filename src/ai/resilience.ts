/** Small, dependency-free building blocks for calling services that fail. */

export type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * Stops calling a provider after `threshold` failures in a row, for `coolMs`. After that one trial
 * call is let through (half-open): success closes the breaker, failure opens it again.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private trial = false;

  constructor(
    readonly threshold = 3,
    readonly coolMs = 60_000,
    private now: () => number = Date.now,
  ) {}

  state(): BreakerState {
    if (this.failures < this.threshold) return 'closed';
    return this.now() < this.openUntil ? 'open' : 'half-open';
  }

  /** True when a call may go ahead now. In half-open state only one trial call at a time. */
  tryAcquire(): boolean {
    const s = this.state();
    if (s === 'closed') return true;
    if (s === 'open' || this.trial) return false;
    this.trial = true;
    return true;
  }

  success() {
    this.failures = 0;
    this.trial = false;
  }

  failure() {
    this.trial = false;
    this.failures++;
    if (this.failures >= this.threshold) this.openUntil = this.now() + this.coolMs;
  }
}

/** At most `max` calls at once; the rest wait their turn (first come, first served). */
export class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(readonly max: number) {}

  get busy() {
    return this.active;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener('abort', stop);
          resolve();
        };
        const stop = () => {
          this.waiting = this.waiting.filter((w) => w !== go);
          reject(signal!.reason ?? new Error('aborted'));
        };
        this.waiting.push(go);
        signal?.addEventListener('abort', stop, { once: true });
      });
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export class TimeoutError extends Error {}

/**
 * Runs `fn` with a signal that aborts after `ms` or when `parent` aborts. Rejects with TimeoutError
 * on time, even if `fn` ignores the signal.
 */
export async function withTimeout<T>(ms: number, parent: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  let onParent = () => ctrl.abort(parent!.reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // Give up at once when the caller does, even if `fn` ignores its signal.
    onParent = () => {
      ctrl.abort(parent!.reason);
      reject(parent!.reason ?? new Error('aborted'));
    };
    if (parent?.aborted) onParent();
    parent?.addEventListener('abort', onParent, { once: true });
    timer = setTimeout(() => {
      const e = new TimeoutError(`No answer within ${Math.round(ms / 1000)} s`);
      ctrl.abort(e);
      reject(e);
    }, ms);
  });
  try {
    return await Promise.race([fn(ctrl.signal), timeout]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParent);
  }
}
