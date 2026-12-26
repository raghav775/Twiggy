import {
  type FailureKind,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
  type LlmToolCall,
  ProviderError,
  type Usage,
} from './types.js';

export type Effort = 'low' | 'medium' | 'high';
export interface ProviderOptions {
  apiKey: string;
  effort: Effort;
  /** For one request. The turn as a whole has its own limit. */
  timeoutMs: number;
  /** Only tests change this. */
  baseUrl?: string | undefined;
}

// What the wire format may contain. Nothing in it is trusted: every field is checked before use.
type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Anything longer than this is an allowance that has run out, not a pause. */
const QUOTA_MS = 120_000;
/** Control tokens of open-weight models. Seeing one means that a tool call leaked into the text. */
const LEAKED =
  /<\|(?:start|end|channel|message|call|return|constrain|tool_call\w*)\|>|<\/?tool_call>/;

/**
 * The chat-completions format, which Groq, Gemini and OpenRouter all speak. It is plain HTTP and
 * JSON: no vendor's SDK is involved. What differs between them lives in the subclasses.
 *
 * Answers are not streamed, because nothing a model writes is shown before it has been checked.
 */
export abstract class ChatCompletionsProvider implements LlmProvider {
  abstract readonly name: string;
  protected abstract readonly url: string;
  constructor(
    readonly model: string,
    protected readonly o: ProviderOptions,
  ) {}

  /** Fields this vendor wants in the request, such as how much to reason. */
  protected abstract extra(): Loose;
  /** Reads a failure the way this vendor reports it. Null leaves it to the status code. */
  protected classify?(
    status: number,
    message: string,
    error: Loose,
  ): { kind: FailureKind; retryAfterMs?: number | null } | null;
  /** Returns a reason when the answer shows that this account pays for requests. */
  protected charged?(headers: Headers, usage: Loose): string | null;
  /** The form of a tool's schema that this vendor works best with. */
  protected schema(s: Loose): Loose {
    return s;
  }
  /** What the request cost, for vendors that say so. */
  protected cost?(usage: Loose): number | null;
  /** Gives a rebuilt tool call whatever this vendor insists on. */
  protected foreignCall(call: Loose): Loose {
    return call;
  }

  /** One request, repeated once if the first attempt failed in a way that usually passes. */
  async step(req: LlmRequest): Promise<LlmStep> {
    try {
      return await this.request(req);
    } catch (e) {
      const retry =
        e instanceof ProviderError &&
        ['connection', 'overloaded', 'invalid_response'].includes(e.kind) &&
        (e.retryAfterMs ?? 0) <= 2000 &&
        !req.signal.aborted;
      if (!retry) throw e;
      await new Promise((ok) => setTimeout(ok, Math.max(400, e.retryAfterMs ?? 0)));
      return this.request(req);
    }
  }

  protected fail(
    kind: FailureKind,
    message: string,
    retryAfterMs?: number | null,
    status?: number,
  ) {
    // Some vendors quote part of the key back, or name the account. Neither must reach a log.
    const safe = message
      .replaceAll(this.o.apiKey, '[key]')
      .replace(/\b(?:gsk_|sk-or-|sk-|AIza)[\w*-]{4,}/g, '[key]')
      .replace(/\b(?:org|proj|user)[_-]\w{8,}/g, '[account]')
      .slice(0, 300);
    return new ProviderError(
      this.name,
      this.model,
      kind,
      safe,
      retryAfterMs ?? null,
      status ?? null,
    );
  }

  private async request(req: LlmRequest): Promise<LlmStep> {
    const timeout = AbortSignal.timeout(this.o.timeoutMs);
    const signal = AbortSignal.any([req.signal, timeout]);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.o.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'system', content: req.system }, ...this.wire(req.messages)],
          ...(req.tools.length
            ? {
                tools: req.tools.map((t) => ({
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: this.schema(t.inputSchema),
                  },
                })),
                tool_choice: 'auto',
              }
            : {}),
          ...this.extra(),
        }),
        signal,
        redirect: 'error',
      });
      return this.read(res, await res.text());
    } catch (e) {
      if (e instanceof ProviderError || req.signal.aborted) throw e;
      if (timeout.aborted)
        throw this.fail('timeout', `No complete answer within ${this.o.timeoutMs} ms.`);
      throw this.fail('connection', `The connection failed: ${reason(e)}`);
    }
  }

  private wire(messages: LlmMessage[]): Loose[] {
    return messages.flatMap((m): Loose[] => {
      if (m.role === 'user') return [{ role: 'user', content: m.text }];
      if (m.role === 'tool')
        return m.results.map((r) => ({
          role: 'tool',
          tool_call_id: r.id,
          name: r.name,
          content: r.content,
        }));
      if (m.raw?.provider === this.id) return [m.raw.message as Loose];
      return [
        {
          role: 'assistant',
          content: m.text,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) =>
                  this.foreignCall({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
                  }),
                ),
              }
            : {}),
        },
      ];
    });
  }
  private get id() {
    return `${this.name}:${this.model}`;
  }

  private failure(status: number, body: Loose, headers?: Headers): ProviderError {
    const error = obj(body.error);
    const message = str(error.message) || str(body.message) || `HTTP ${status}`;
    const header = headers?.get('retry-after');
    const seconds = header && /^\d+(\.\d+)?$/.test(header) ? Number(header) : null;
    const own = this.classify?.(status, message, error);
    const wait = own?.retryAfterMs ?? (seconds === null ? null : seconds * 1000);
    let kind: FailureKind =
      own?.kind ??
      (status === 401 || status === 403
        ? 'auth'
        : status === 402
          ? 'not_free'
          : status === 404 || status === 410
            ? 'model_unavailable'
            : status === 413
              ? 'too_long'
              : status === 408 || status === 504
                ? 'timeout'
                : status === 429
                  ? 'rate_limit'
                  : status >= 500
                    ? 'overloaded'
                    : /context.{0,20}(length|window)|too (long|large)|maximum.{0,20}tokens/i.test(
                          message,
                        )
                      ? 'too_long'
                      : 'bad_request');
    if (kind === 'rate_limit' && (wait ?? 0) > QUOTA_MS) kind = 'quota';
    return this.fail(kind, message, wait, status);
  }

  private read(res: Response, text: string): LlmStep {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Proxies and load balancers answer in HTML. The status code still says enough.
      if (res.ok) throw this.fail('invalid_response', 'The answer was not JSON.');
    }
    // Gemini wraps its errors in a list.
    const body = obj(Array.isArray(parsed) ? parsed[0] : parsed);
    if (!res.ok || body.error) {
      const code = num(obj(body.error).code);
      throw this.failure(res.ok ? code || 500 : res.status, body, res.headers);
    }
    const usage = obj(body.usage);
    const choice = obj(list(body.choices)[0]);
    const message = obj(choice.message);
    const said = str(message.content);
    const calls = list(message.tool_calls).map(obj);
    const finish = str(choice.finish_reason);
    const paid = this.charged?.(res.headers, usage);
    if (paid) throw this.fail('not_free', paid);
    if (finish === 'error') throw this.fail('overloaded', 'The model stopped with an error.');
    if (LEAKED.test(said))
      throw this.fail('invalid_response', 'A tool call was written out as text.');
    // A call that was cut short may still parse, with half its arguments missing. It is dropped.
    const cut = finish === 'length';
    const refused = finish === 'content_filter' || finish === 'refusal';
    const toolCalls = cut || refused ? [] : calls.map(toCall);
    if (toolCalls.some((c) => !c.name))
      throw this.fail('invalid_response', 'A tool call had no name.');
    if (!toolCalls.length && !refused && !said.trim())
      throw this.fail(
        'invalid_response',
        cut ? 'The answer was cut off.' : 'The answer was empty.',
      );
    return {
      text: said,
      toolCalls,
      raw: {
        provider: this.id,
        message: {
          role: 'assistant',
          content: said,
          ...(toolCalls.length
            ? {
                // Kept as they came, because some vendors attach data that they want back.
                tool_calls: calls.map((c, i) => ({
                  ...c,
                  id: toolCalls[i]!.id,
                  function: {
                    name: toolCalls[i]!.name,
                    // Broken arguments would make the next request fail as well.
                    arguments: toolCalls[i]!.input ? str(obj(c.function).arguments) || '{}' : '{}',
                  },
                })),
              }
            : {}),
        },
      },
      stop: refused ? 'refused' : cut ? 'truncated' : toolCalls.length ? 'tools' : 'end',
      usage: this.usage(usage),
    };
  }

  private usage(u: Loose): Usage {
    const input = num(u.prompt_tokens);
    return {
      inputTokens: input,
      // Gemini leaves its thinking out of completion_tokens, but counts it in the total.
      outputTokens: Math.max(num(u.completion_tokens), num(u.total_tokens) - input),
      costUsd: this.cost?.(u) ?? null,
    };
  }
}

function toCall(call: Loose, i: number): LlmToolCall {
  const f = obj(call.function);
  const [id, name, args] = [str(call.id) || `call_${i + 1}`, str(f.name), str(f.arguments)];
  try {
    const v: unknown = args.trim() ? JSON.parse(args) : {};
    if (v === null) return { id, name, input: {} };
    return { id, name, input: typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : null };
  } catch {
    return { id, name, input: null };
  }
}

const reason = (e: unknown) => {
  const cause = (e as { cause?: { code?: unknown } }).cause?.code;
  return typeof cause === 'string' ? cause : e instanceof Error ? e.name : 'unknown error';
};
