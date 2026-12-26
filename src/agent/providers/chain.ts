import {
  type FailureKind,
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
  ProviderError,
} from './types.js';

export interface ApiError {
  provider: string;
  model: string;
  kind: FailureKind;
}
export interface ChainStatus {
  provider: string;
  model: string;
  ready: boolean;
  reason?: FailureKind;
}
type Log = { warn: (obj: object, msg: string) => void };

/** How long a provider is left alone after a failure that names no time itself. */
const REST_MS: Record<FailureKind, number> = {
  rate_limit: 20_000,
  quota: 60 * 60_000,
  auth: 60 * 60_000,
  model_unavailable: 10 * 60_000,
  timeout: 60_000,
  connection: 15_000,
  overloaded: 30_000,
  // These concern one request. The next one may well work.
  too_long: 0,
  invalid_response: 0,
  bad_request: 0,
  not_free: Number.POSITIVE_INFINITY,
};

/**
 * Tries the configured providers in order. One that fails rests before it is asked again, so a used-up
 * allowance costs one request and not one per message. When none can answer, the caller falls back to
 * the rules engine. Every provider here is on a free tier, and none is ever swapped for a paid one.
 */
export class ProviderChain {
  private readonly rest = new Map<LlmProvider, { until: number; reason: FailureKind }>();
  constructor(
    readonly providers: LlmProvider[],
    private readonly log: Log,
    /** The most one turn may spend waiting for a rate limit to pass. */
    private readonly maxWaitMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get status(): ChainStatus[] {
    return this.providers.map((p) => {
      const r = this.rest.get(p);
      const resting = !!r && r.until > this.now();
      return {
        provider: p.name,
        model: p.model,
        ready: !resting,
        ...(resting ? { reason: r.reason } : {}),
      };
    });
  }

  /** One turn. It stays with the provider that last answered and remembers what went wrong. */
  turn(): Turn {
    return new Turn(this.providers, this.rest, this.log, this.maxWaitMs, this.now);
  }
}

export class Turn {
  readonly errors: ApiError[] = [];
  requests = 0;
  /** The provider that answered last. */
  current: LlmProvider | null = null;
  private waited = 0;
  constructor(
    private readonly providers: LlmProvider[],
    private readonly rest: Map<LlmProvider, { until: number; reason: FailureKind }>,
    private readonly log: Log,
    private readonly maxWaitMs: number,
    private readonly now: () => number,
  ) {}

  async step(req: LlmRequest): Promise<LlmStep> {
    let last: ProviderError | null = null;
    // Ends because every pass either returns, waits (from a fixed allowance) or gives up.
    for (;;) {
      const order = this.current
        ? [this.current, ...this.providers.filter((p) => p !== this.current)]
        : this.providers;
      for (const p of order) {
        if ((this.rest.get(p)?.until ?? 0) > this.now()) continue;
        try {
          this.requests++;
          const step = await p.step(req);
          this.rest.delete(p);
          this.current = p;
          return step;
        } catch (e) {
          if (!(e instanceof ProviderError)) throw e;
          last = e;
          this.failed(p, e);
        }
      }
      const wait = this.shortestWait();
      if (wait === null || req.signal.aborted)
        throw last ?? new ProviderError('none', 'none', 'quota', 'Every provider is resting.');
      this.waited += wait;
      await pause(wait, req.signal);
    }
  }

  private failed(p: LlmProvider, e: ProviderError) {
    this.errors.push({ provider: p.name, model: p.model, kind: e.kind });
    const ms = e.retryAfterMs ?? REST_MS[e.kind];
    if (REST_MS[e.kind] > 0)
      this.rest.set(p, { until: this.now() + Math.max(ms, 250), reason: e.kind });
    this.log.warn(
      {
        provider: p.name,
        model: p.model,
        kind: e.kind,
        status: e.status,
        retry_after_ms: e.retryAfterMs,
        detail: e.message,
      },
      'model provider failed',
    );
  }

  /** Until the first rate limit passes, if that is within what this turn may still wait. */
  private shortestWait(): number | null {
    const waits = this.providers
      .map((p) => this.rest.get(p))
      .filter((r) => r?.reason === 'rate_limit')
      .map((r) => Math.max(r!.until - this.now(), 0) + 50);
    const wait = Math.min(...waits);
    return waits.length && this.waited + wait <= this.maxWaitMs ? wait : null;
  }
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((ok, no) => {
    const abort = () => {
      clearTimeout(timer);
      no(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      ok();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
