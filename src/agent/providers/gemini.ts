import { ChatCompletionsProvider } from './chat-completions.js';

/**
 * Text models whose free-tier column says "Free of charge" for input and output on
 * https://aistudio.google.com/docs/pricing, read on 26 December 2026. The larger Carbon and Neon
 * models are not on the free tier. The limits depend on the project and are shown only in AI Studio.
 */
export const GEMINI_FREE = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-helium',
  'gemini-4-hydrogen',
] as const;

export class GeminiProvider extends ChatCompletionsProvider {
  readonly name = 'gemini';
  protected readonly url = `${this.o.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta/openai'}/chat/completions`;

  protected extra() {
    return { reasoning_effort: this.o.effort, max_completion_tokens: 4096 };
  }

  protected override classify(status: number, message: string, error: Record<string, unknown>) {
    const details = JSON.stringify(error.details ?? '');
    const said = /retry in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i.exec(message);
    const delay = /"retryDelay":"([\d.]+)s"/.exec(details);
    const wait = said
      ? (Number(said[1] ?? 0) * 3600 + Number(said[2] ?? 0) * 60 + Number(said[3] ?? 0)) * 1000
      : delay
        ? Number(delay[1]) * 1000
        : null;
    if (status === 429)
      return {
        kind: /PerDay|per day/i.test(details + message)
          ? ('quota' as const)
          : ('rate_limit' as const),
        retryAfterMs: wait || null,
      };
    // Google answers 400, not 401, to a key it does not know.
    if (status === 400 && /api key/i.test(message)) return { kind: 'auth' as const };
    return null;
  }

  /**
   * Gemini refuses a tool call in the current turn that lacks its signature. A call made by another
   * provider has none, and this is the value Google documents for that case.
   */
  protected override foreignCall(call: Record<string, unknown>) {
    return {
      ...call,
      extra_content: { google: { thought_signature: 'skip_thought_signature_validator' } },
    };
  }
}
