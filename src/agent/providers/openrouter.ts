import { ChatCompletionsProvider } from './chat-completions.js';

/** OpenRouter sells the same models too. The free copies are the ones whose id ends in `:free`. */
export const isFreeOnOpenRouter = (model: string) =>
  /^~?[\w.-]+\/[\w.-]+:free$/.test(model) || model === 'openrouter/free';

export class OpenRouterProvider extends ChatCompletionsProvider {
  readonly name = 'openrouter';
  protected readonly url = `${this.o.baseUrl ?? 'https://openrouter.ai/api/v1'}/chat/completions`;

  protected extra() {
    return {
      reasoning: { effort: this.o.effort, exclude: true },
      max_tokens: 4096,
      provider: {
        // Asked for in every request, so that no route that costs anything can be chosen.
        max_price: { prompt: 0, completion: 0, request: 0 },
        require_parameters: true,
      },
    };
  }

  protected override classify(status: number, message: string, error: Record<string, unknown>) {
    const meta = (error.metadata ?? {}) as {
      raw?: unknown;
      retry_after_seconds?: unknown;
      headers?: Record<string, unknown>;
    };
    const seconds = Number(meta.retry_after_seconds);
    const reset = Number(meta.headers?.['X-RateLimit-Reset']);
    const wait = seconds ? seconds * 1000 : reset ? Math.max(0, reset - Date.now()) : null;
    if (status === 429)
      return {
        kind: /per-day|per day/i.test(message) ? ('quota' as const) : ('rate_limit' as const),
        retryAfterMs: wait,
      };
    if (status === 404) return { kind: 'model_unavailable' as const };
    return null;
  }

  protected override charged(_headers: Headers, usage: Record<string, unknown>) {
    return typeof usage.cost === 'number' && usage.cost > 0
      ? 'OpenRouter charged for a request. Genie only uses free models.'
      : null;
  }
  protected override cost(usage: Record<string, unknown>) {
    return typeof usage.cost === 'number' ? usage.cost : null;
  }
}
