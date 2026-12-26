import { ChatCompletionsProvider } from './chat-completions.js';

/**
 * Chat models in the free-plan table of https://console.groq.com/docs/rate-limits, read on
 * 26 December 2026. Each allows 10 requests a minute, 100 a day, 8,000 tokens a minute and 200,000 a
 * day, for the whole organisation.
 */
export const GROQ_FREE = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'] as const;

/** The free plan allows 8,000 tokens a minute and the paid Developer plan 250,000. */
const PAID_PLAN_TOKENS_PER_MINUTE = 100_000;

export class GroqProvider extends ChatCompletionsProvider {
  readonly name = 'groq';
  protected readonly url = `${this.o.baseUrl ?? 'https://api.groq.com/openai/v1'}/chat/completions`;

  protected extra() {
    return {
      reasoning_effort: this.o.effort,
      // Reasoning is not shown to anyone, so it need not travel.
      ...(this.model.startsWith('openai/')
        ? { include_reasoning: false }
        : { reasoning_format: 'hidden' }),
      // Reserved in full against the 8,000 tokens a minute before a request is let in, so a generous
      // figure would block the next request of the same turn.
      max_completion_tokens: this.o.effort === 'low' ? 1024 : 2048,
    };
  }

  /**
   * Groq checks a tool call against the schema itself and throws the whole answer away over an unused
   * argument written as null or a number in quotes. Both are mended after this point (see toolkit.ts)
   * and the MCP server validates what is left, so the schema sent here lets them through.
   */
  protected override schema(s: Record<string, unknown>) {
    const required = new Set((s.required as string[] | undefined) ?? []);
    const props = (s.properties ?? {}) as Record<string, Record<string, unknown>>;
    return {
      ...s,
      properties: Object.fromEntries(
        Object.entries(props).map(([name, p]) => {
          if (typeof p.type !== 'string') return [name, p];
          const types = [
            p.type,
            ...(['number', 'integer'].includes(p.type) ? ['string'] : []),
            ...(required.has(name) ? [] : ['null']),
          ];
          return [
            name,
            types.length === 1
              ? p
              : {
                  ...p,
                  type: types,
                  ...(p.enum && !required.has(name)
                    ? { enum: [...(p.enum as unknown[]), null] }
                    : {}),
                },
          ];
        }),
      ),
    };
  }

  protected override classify(status: number, message: string, error: Record<string, unknown>) {
    // "Please try again in 7m12.5s"
    const t = /try again in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i.exec(message);
    const wait = t
      ? (Number(t[1] ?? 0) * 3600 + Number(t[2] ?? 0) * 60 + Number(t[3] ?? 0)) * 1000
      : null;
    // A single request that is larger than a minute's allowance can never succeed as it is.
    if (status === 413 || /request too large/i.test(message)) return { kind: 'too_long' as const };
    if (status === 429)
      return {
        kind: /per day|\b[RT]PD\b/i.test(message) ? ('quota' as const) : ('rate_limit' as const),
        retryAfterMs: wait || null,
      };
    if (error.code === 'tool_use_failed' || error.failed_generation !== undefined)
      return { kind: 'invalid_response' as const };
    if (/decommissioned|does not exist/i.test(message))
      return { kind: 'model_unavailable' as const };
    return null;
  }

  protected override charged(headers: Headers) {
    const perMinute = Number(headers.get('x-ratelimit-limit-tokens') ?? 0);
    return perMinute >= PAID_PLAN_TOKENS_PER_MINUTE
      ? `This key allows ${perMinute} tokens a minute, which is a paid Groq plan. Genie only uses the free plan.`
      : null;
  }
  protected override cost() {
    return 0;
  }
}
