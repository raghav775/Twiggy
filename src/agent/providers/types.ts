/** Everything Genie needs from a model vendor. Business rules live elsewhere, so models are interchangeable. */
export interface LlmTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface LlmToolCall {
  id: string;
  name: string;
  /** Null when the model's arguments were not a JSON object, so that nobody mistakes them for `{}`. */
  input: Record<string, unknown> | null;
}
export type LlmMessage =
  | { role: 'user'; text: string }
  | {
      role: 'assistant';
      text: string;
      toolCalls?: LlmToolCall[];
      /** The vendor's own message. Only the provider that wrote it replays it; others rebuild it. */
      raw?: { provider: string; message: unknown } | undefined;
    }
  | {
      role: 'tool';
      results: { id: string; name: string; content: string; isError: boolean }[];
    };
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** What the provider says it charged. Null when it does not say, so that it is never guessed. */
  costUsd: number | null;
}
export interface LlmStep {
  text: string;
  toolCalls: LlmToolCall[];
  raw?: { provider: string; message: unknown } | undefined;
  stop: 'end' | 'tools' | 'refused' | 'truncated';
  usage: Usage;
}
export interface LlmRequest {
  system: string;
  tools: LlmTool[];
  messages: LlmMessage[];
  signal: AbortSignal;
}
export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  step(req: LlmRequest): Promise<LlmStep>;
}

/** Why a request to a provider failed, in terms that decide what to do next. */
export type FailureKind =
  /** Too many requests or tokens for the moment. Worth trying again after `retryAfterMs`. */
  | 'rate_limit'
  /** The free allowance is used up for longer than anyone would wait. */
  | 'quota'
  | 'auth'
  | 'timeout'
  | 'connection'
  | 'overloaded'
  | 'model_unavailable'
  /** The request does not fit the model's context or the plan's tokens per minute. */
  | 'too_long'
  /** The answer could not be used: broken JSON, an empty reply, a cut-off stream. */
  | 'invalid_response'
  | 'bad_request'
  /** Something about the account or the answer shows that requests are being charged for. */
  | 'not_free';

/** Carries only what is safe to log: never headers, keys or the user's text. */
export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly model: string,
    readonly kind: FailureKind,
    message: string,
    readonly retryAfterMs: number | null = null,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
