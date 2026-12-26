import { afterEach, describe, expect, it } from 'vitest';
import type { ChatCompletionsProvider } from '../../src/agent/providers/chat-completions.js';
import { ProviderChain } from '../../src/agent/providers/chain.js';
import { GeminiProvider } from '../../src/agent/providers/gemini.js';
import { GroqProvider } from '../../src/agent/providers/groq.js';
import { OpenRouterProvider } from '../../src/agent/providers/openrouter.js';
import {
  type LlmMessage,
  type LlmRequest,
  type LlmStep,
  ProviderError,
} from '../../src/agent/providers/types.js';
import { type Answer, mockLlm, type MockLlm } from '../mock-llm.js';

/** Mocked provider tests: a local HTTP server plays the vendor. No model and no key is involved. */
const KEY = 'gsk_test0123456789abcdef';
const mocks: MockLlm[] = [];
afterEach(async () => {
  await Promise.all(mocks.splice(0).map((m) => m.close()));
});
const MODELS = {
  groq: [GroqProvider, 'openai/gpt-oss-120b'],
  gemini: [GeminiProvider, 'gemini-3.5-flash-lite'],
  openrouter: [OpenRouterProvider, 'some/model:free'],
} as const;
async function make(kind: keyof typeof MODELS, answers: Answer[], timeoutMs = 3000) {
  const mock = await mockLlm(answers);
  mocks.push(mock);
  const [Provider, model] = MODELS[kind];
  const provider: ChatCompletionsProvider = new Provider(model, {
    apiKey: KEY,
    effort: 'low',
    timeoutMs,
    baseUrl: mock.url,
  });
  return { mock, provider };
}
const ask = (messages: LlmMessage[] = [{ role: 'user', text: 'dosa' }]): LlmRequest => ({
  system: 'S',
  tools: [{ name: 'search_restaurants', description: 'd', inputSchema: { type: 'object' } }],
  messages,
  signal: AbortSignal.timeout(10_000),
});
const failure = (p: Promise<LlmStep>) =>
  p.then(
    () => null,
    (e: unknown) => (e instanceof ProviderError ? e : Promise.reject(e as Error)),
  );
const error = (message: string, more = {}) => ({ error: { message, ...more } });

describe('requests', () => {
  it('sends the prompt, the tools and the key, and reads text, calls and usage', async () => {
    const { mock, provider } = await make('groq', [
      { text: 'Looking.', calls: [['search_restaurants', { query: 'dosa' }]] },
    ]);
    const r = await provider.step(ask());
    expect(r).toMatchObject({
      text: 'Looking.',
      stop: 'tools',
      toolCalls: [{ id: 'c1', name: 'search_restaurants', input: { query: 'dosa' } }],
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0 },
    });
    const [sent] = mock.seen;
    expect(sent!.path).toBe('/chat/completions');
    expect(sent!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(sent!.body).toMatchObject({
      model: 'openai/gpt-oss-120b',
      reasoning_effort: 'low',
      messages: [
        { role: 'system', content: 'S' },
        { role: 'user', content: 'dosa' },
      ],
      tools: [{ type: 'function', function: { name: 'search_restaurants' } }],
    });
  });
  it('sends Groq a schema that lets an unused argument be null', async () => {
    const { mock, provider } = await make('groq', [{ text: 'ok' }]);
    await provider.step({
      ...ask(),
      tools: [
        {
          name: 't',
          description: 'd',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              n: { type: 'integer', minimum: 1 },
              sort: { type: 'string', enum: ['price'] },
              list: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'n'],
          },
        },
      ],
    });
    expect(mock.seen[0]!.body.tools[0].function.parameters).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string' },
        n: { type: ['integer', 'string'], minimum: 1 },
        sort: { type: ['string', 'null'], enum: ['price', null] },
        list: { type: ['array', 'null'], items: { type: 'string' } },
      },
      required: ['id', 'n'],
    });
  });
  it('asks OpenRouter for free routes only, every time', async () => {
    const { mock, provider } = await make('openrouter', [{ text: 'a' }]);
    await provider.step(ask());
    expect(mock.seen[0]!.body.provider).toMatchObject({
      max_price: { prompt: 0, completion: 0, request: 0 },
    });
  });
  it('gives Gemini its own signature back, and its documented stand-in for foreign calls', async () => {
    const signature = { extra_content: { google: { thought_signature: 'sig-1' } } };
    const { mock, provider } = await make('gemini', [
      // Gemini says "stop" even when it wants a tool.
      { calls: [['search_restaurants', {}, signature]], finish: 'stop' },
      { text: 'ok' },
      { text: 'ok' },
    ]);
    const first = await provider.step(ask());
    expect(first.stop).toBe('tools');
    const turn = (raw?: LlmStep['raw']): LlmMessage[] => [
      { role: 'user', text: 'dosa' },
      { role: 'assistant', text: '', toolCalls: first.toolCalls, raw },
      {
        role: 'tool',
        results: [{ id: 'c1', name: 'search_restaurants', content: '{}', isError: false }],
      },
    ];
    await provider.step(ask(turn(first.raw)));
    await provider.step(
      ask(turn({ provider: 'groq:other', message: { secret: 'not for Gemini' } })),
    );
    const call = (i: number) => mock.seen[i]!.body.messages[2].tool_calls[0];
    expect(call(1)).toMatchObject({ id: 'c1', ...signature });
    expect(call(2).extra_content.google.thought_signature).toBe('skip_thought_signature_validator');
    expect(JSON.stringify(mock.seen[2]!.body)).not.toContain('not for Gemini');
  });
  it('counts thinking that a vendor leaves out of the completion tokens', async () => {
    const { provider } = await make('gemini', [
      { text: 'ok', usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 160 } },
    ]);
    expect((await provider.step(ask())).usage).toEqual({
      inputTokens: 100,
      outputTokens: 60,
      // Gemini does not say whether a project pays, so no cost is claimed.
      costUsd: null,
    });
  });
});

describe('answers that cannot be used', () => {
  it.each([
    ['broken JSON', '{"query": "do'],
    ['a list', '["dosa"]'],
    ['a string', '"dosa"'],
  ])('marks tool arguments that are %s, and does not replay them', async (_, args) => {
    const { provider } = await make('groq', [{ calls: [['search_restaurants', args]] }]);
    const r = await provider.step(ask());
    expect(r.toolCalls[0]!.input).toBeNull();
    expect((r.raw!.message as { tool_calls: unknown[] }).tool_calls[0]).toMatchObject({
      function: { arguments: '{}' },
    });
  });
  it.each<[string, Answer]>([
    ['is empty', { text: '  ' }],
    ['is not JSON', { body: '<html>Bad gateway</html>' }],
    ['has no choices', { body: { choices: [] } }],
    ['is null', { body: 'null' }],
    ['calls a tool without a name', { calls: [['', {}]] }],
    ['writes a tool call as text', { text: '<|channel|>commentary to=functions.search <|call|>' }],
    ['was cut off before it said anything', { text: '', finish: 'length' }],
    ['reports a failed generation', { status: 400, body: error('x', { code: 'tool_use_failed' }) }],
  ])('retries once when the answer %s', async (_, bad) => {
    const good = await make('groq', [bad, { text: 'Here you go.' }]);
    expect((await good.provider.step(ask())).text).toBe('Here you go.');
    expect(good.mock.seen).toHaveLength(2);
    const never = await make('groq', [bad, bad, { text: 'too late' }]);
    expect((await failure(never.provider.step(ask())))!.kind).toBe('invalid_response');
    expect(never.mock.seen).toHaveLength(2);
  });
  it('never runs a tool call that was cut short', async () => {
    const { provider } = await make('groq', [
      { text: 'I will', calls: [['add_to_cart', { quantity: 2 }]], finish: 'length' },
    ]);
    expect(await provider.step(ask())).toMatchObject({ stop: 'truncated', toolCalls: [] });
  });
});

describe('failures', () => {
  type Kind = keyof typeof MODELS;
  it.each<[Kind, string, Answer, string, number | null]>([
    ['groq', '401', { status: 401, body: error('Invalid API Key') }, 'auth', null],
    ['groq', '403', { status: 403, body: error('Forbidden') }, 'auth', null],
    ['groq', '404', { status: 404, body: error('no such model') }, 'model_unavailable', null],
    [
      'groq',
      'a retired model',
      { status: 400, body: error('The model has been decommissioned') },
      'model_unavailable',
      null,
    ],
    ['groq', '413', { status: 413, body: error('Request too large') }, 'too_long', null],
    [
      'groq',
      'a full context',
      { status: 400, body: error('Please reduce the length: maximum context length is 131072') },
      'too_long',
      null,
    ],
    ['groq', '422', { status: 422, body: error('unprocessable') }, 'bad_request', null],
    [
      'groq',
      'the tokens of a minute',
      {
        status: 429,
        headers: { 'retry-after': '7' },
        body: error('Limit reached on tokens per minute (TPM). Please try again in 6.5s.'),
      },
      'rate_limit',
      6500,
    ],
    [
      'groq',
      'the requests of a day',
      {
        status: 429,
        body: error('Limit reached on requests per day (RPD). Please try again in 14m24s.'),
      },
      'quota',
      864_000,
    ],
    [
      'gemini',
      'a minute',
      {
        status: 429,
        body: [error('Quota exceeded. Please retry in 21.5s.', { status: 'RESOURCE_EXHAUSTED' })],
      },
      'rate_limit',
      21_500,
    ],
    [
      'gemini',
      'a day',
      {
        status: 429,
        body: [
          error('Quota exceeded.', {
            details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProject-FreeTier' }] }],
          }),
        ],
      },
      'quota',
      null,
    ],
    ['gemini', 'a bad key', { status: 400, body: [error('API key not valid.')] }, 'auth', null],
    [
      'openrouter',
      'the free requests of a day',
      { status: 429, body: error('Rate limit exceeded: free-models-per-day') },
      'quota',
      null,
    ],
    [
      'openrouter',
      'a busy upstream',
      { status: 429, body: error('Provider error', { metadata: { retry_after_seconds: 5 } }) },
      'rate_limit',
      5000,
    ],
    ['openrouter', 'no credit', { status: 402, body: error('Insufficient') }, 'not_free', null],
    [
      'openrouter',
      'an error inside a 200',
      { status: 200, body: error('Upstream busy', { code: 429 }) },
      'rate_limit',
      null,
    ],
  ])('%s: understands %s', async (kind, _, answer, expected, wait) => {
    const { mock, provider } = await make(kind, [answer]);
    const e = (await failure(provider.step(ask())))!;
    expect([e.kind, e.retryAfterMs]).toEqual([expected, wait]);
    expect(mock.seen).toHaveLength(1);
  });
  it.each<[string, Answer, string]>([
    ['500', { status: 500, body: 'oops' }, 'overloaded'],
    ['503', { status: 503, body: error('over capacity') }, 'overloaded'],
    ['a dropped connection', { drop: true }, 'connection'],
  ])('retries %s once, then gives up', async (_, answer, kind) => {
    const { mock, provider } = await make('groq', [answer, answer, { text: 'too late' }]);
    expect((await failure(provider.step(ask())))!.kind).toBe(kind);
    expect(mock.seen).toHaveLength(2);
  });
  it('gives up on a provider that does not answer in time, without asking again', async () => {
    const { mock, provider } = await make('groq', [{ hang: true }, { text: 'late' }], 150);
    expect((await failure(provider.step(ask())))!.kind).toBe('timeout');
    expect(mock.seen).toHaveLength(1);
  });
  it('stops at once when the user leaves', async () => {
    const { provider } = await make('groq', [{ hang: true }]);
    const user = new AbortController();
    setTimeout(() => user.abort(), 50);
    await expect(provider.step({ ...ask(), signal: user.signal })).rejects.toThrow(/abort/i);
  });
  it('keeps the key out of error messages', async () => {
    const quoted = `Incorrect API key provided: ${KEY}. Also seen: sk-or-v1-abcdef123, AIzaSyA1234567.`;
    const { provider } = await make('groq', [{ status: 401, body: error(quoted) }]);
    const e = (await failure(provider.step(ask())))!;
    expect(e.message).toBe('Incorrect API key provided: [key]. Also seen: [key], [key].');
    expect(JSON.stringify({ ...e, m: e.message, s: e.stack })).not.toContain(KEY);
  });
  it('keeps the account out of error messages', async () => {
    const quoted =
      'Rate limit reached in organization `org_01abcdefghijklmnop` on tokens per minute';
    const { provider } = await make('groq', [{ status: 429, body: error(quoted) }]);
    const e = (await failure(provider.step(ask())))!;
    expect(e.message).toBe('Rate limit reached in organization `[account]` on tokens per minute');
  });
});

describe('nothing is ever paid for', () => {
  it('drops a Groq key that belongs to a paid plan', async () => {
    const { provider } = await make('groq', [
      { text: 'hi', headers: { 'x-ratelimit-limit-tokens': '250000' } },
    ]);
    const e = (await failure(provider.step(ask())))!;
    expect(e.kind).toBe('not_free');
    expect(e.message).toMatch(/paid Groq plan/);
  });
  it('accepts the free plan', async () => {
    const { provider } = await make('groq', [
      { text: 'hi', headers: { 'x-ratelimit-limit-tokens': '8000' } },
    ]);
    expect((await provider.step(ask())).text).toBe('hi');
  });
  it('drops OpenRouter as soon as a request was charged for', async () => {
    const { provider } = await make('openrouter', [
      { text: 'hi', usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0001 } },
    ]);
    expect((await failure(provider.step(ask())))!.kind).toBe('not_free');
  });
});

describe('the chain of providers', () => {
  const logged: { obj: object; msg: string }[] = [];
  const log = { warn: (obj: object, msg: string) => void logged.push({ obj, msg }) };
  async function chain(a: Answer[], b: Answer[], maxWait = 0, now?: () => number) {
    const [first, second] = [await make('groq', a), await make('gemini', b)];
    return {
      first: first.mock,
      second: second.mock,
      chain: new ProviderChain([first.provider, second.provider], log, maxWait, now),
    };
  }
  const limited = (wait: string): Answer => ({
    status: 429,
    headers: { 'retry-after': wait },
    body: error('TPM'),
  });

  it('asks the second provider when the first is out, and then leaves the first alone', async () => {
    let time = 0;
    const c = await chain(
      [{ status: 429, body: error('per day (RPD). Try again in 2h0m0s') }, { text: 'back' }],
      [{ text: 'one' }, { text: 'two' }],
      0,
      () => time,
    );
    const turn = c.chain.turn();
    expect((await turn.step(ask())).text).toBe('one');
    expect(turn.current!.name).toBe('gemini');
    expect(turn.errors).toEqual([
      { provider: 'groq', model: 'openai/gpt-oss-120b', kind: 'quota' },
    ]);
    expect(c.chain.status[0]).toMatchObject({ ready: false, reason: 'quota' });
    expect((await c.chain.turn().step(ask())).text).toBe('two');
    expect(c.first.seen).toHaveLength(1);
    time = 2 * 3600_000 + 1000;
    expect((await c.chain.turn().step(ask())).text).toBe('back');
    expect(c.chain.status[0]).toEqual({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      ready: true,
    });
  });
  it('stays with the provider that answered for the rest of the turn', async () => {
    let time = 0;
    const c = await chain(
      [limited('1'), { text: 'no' }],
      [{ text: '1' }, { text: '2' }],
      0,
      () => time,
    );
    const turn = c.chain.turn();
    await turn.step(ask());
    time = 60_000;
    expect((await turn.step(ask())).text).toBe('2');
  });
  it('waits for a short rate limit when nobody else can answer, but only so long', async () => {
    const down = { status: 401, body: error('bad key') };
    const waits = await chain([limited('0.3'), { text: 'after a pause' }], [down], 1000);
    expect((await waits.chain.turn().step(ask())).text).toBe('after a pause');
    const tooLong = await chain([limited('5'), { text: 'never' }], [down], 1000);
    expect((await failure(tooLong.chain.turn().step(ask())))!.kind).toBe('auth');
    // The allowance is for the whole turn, so repeated limits cannot keep a user waiting.
    const again = await chain(
      Array.from({ length: 20 }, () => limited('0.3')),
      [down],
      1000,
    );
    expect((await failure(again.chain.turn().step(ask())))!.kind).toBe('rate_limit');
    expect(again.first.seen.length).toBeLessThanOrEqual(4);
  });
  it('never goes back to an account that turned out to be charged', async () => {
    const paid = { text: 'x', headers: { 'x-ratelimit-limit-tokens': '250000' } };
    let time = 0;
    const c = await chain([paid], [{ text: 'free' }, { text: 'free' }], 0, () => time);
    await c.chain.turn().step(ask());
    time = 1e15;
    await c.chain.turn().step(ask());
    expect(c.first.seen).toHaveLength(1);
    expect(c.chain.status[0]).toMatchObject({ ready: false, reason: 'not_free' });
  });
  it('logs what failed without the key, the prompt or the headers', async () => {
    logged.length = 0;
    const c = await chain([{ status: 401, body: error(`bad key ${KEY}`) }], [{ text: 'ok' }]);
    await c.chain.turn().step(ask([{ role: 'user', text: 'my private message' }]));
    const text = JSON.stringify(logged);
    expect(text).toMatch(/"kind":"auth"/);
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/private message|authorization|bearer/i);
  });
});
