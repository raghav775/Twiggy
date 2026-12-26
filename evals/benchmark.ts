/**
 * Real model benchmark: `npm run benchmark -- --model groq:openai/gpt-oss-120b [--tasks core|official|all]`.
 *
 * Every figure comes from live requests to the named model on its provider's free tier. Nothing is
 * mocked, and a task that a daily limit cut off is recorded as not run, never as passed or failed.
 * Results are kept per model and task, so a run continues where the last one stopped.
 *
 * `--report` rebuilds evals/results/benchmark/report.md from those files without asking any model.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { SYSTEM } from '../src/agent/llm.js';
import { REGISTRY, type ProviderName } from '../src/agent/providers/index.js';
import {
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
  ProviderError,
} from '../src/agent/providers/types.js';
import { offer } from '../src/agent/toolkit.js';
import type { Intent } from '../src/ingest/dataset.js';
import { type BenchmarkFile, type TaskRecord, benchmarkReport } from './benchmark-report.js';
import { converse, DEFAULT_BUDGET, startLocal } from './client.js';
import { type Check, judge, type Turn } from './judge.js';
import { loadOracle } from './oracle.js';
import { buildTasks, type Criterion, habits, type Score, withPoison } from './tasks.js';
import { nextMessage } from './user.js';

const DIR = 'evals/results/benchmark';
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

/** Published or observed free limits per minute, kept to on purpose so that waiting replaces failing. */
const PACE: Record<ProviderName, { requests: number; tokens: number; reserve?: number }> = {
  groq: { requests: 10, tokens: 8000, reserve: 1100 },
  gemini: { requests: 12, tokens: 200_000 },
  openrouter: { requests: 15, tokens: 1_000_000 },
};

/** Times every request, keeps to the pace, and sits out short rate limits. */
class Metered implements LlmProvider {
  readonly name: string;
  readonly model: string;
  requests: { ms: number; ok: boolean; kind?: string; tokens: number }[] = [];
  /** Set once the provider says that the day's allowance is gone. */
  exhausted: string | null = null;
  private recent: { at: number; tokens: number }[] = [];
  constructor(
    private readonly inner: LlmProvider,
    private readonly pace: { requests: number; tokens: number; reserve?: number },
    private readonly budget: number,
  ) {
    this.name = inner.name;
    this.model = inner.model;
  }
  private async slot() {
    for (;;) {
      const now = Date.now();
      this.recent = this.recent.filter((r) => now - r.at < 61_000);
      // Allowances refill evenly, so what was used half a minute ago counts half.
      const used = this.recent.reduce((n, r) => n + r.tokens * (1 - (now - r.at) / 61_000), 0);
      const next =
        Math.max(2000, ...this.recent.slice(-3).map((r) => r.tokens)) * 1.1 +
        (this.pace.reserve ?? 0);
      if (!this.recent.length) return;
      if (this.recent.length < this.pace.requests && used + next <= this.pace.tokens) return;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }
  async step(req: LlmRequest): Promise<LlmStep> {
    for (let attempt = 1; ; attempt++) {
      if (this.exhausted || this.requests.length >= this.budget) {
        this.exhausted ??= 'the request limit of this run';
        throw new ProviderError(this.name, this.model, 'quota', this.exhausted);
      }
      await this.slot();
      const started = performance.now();
      const mark = { at: Date.now(), tokens: 0 };
      this.recent.push(mark);
      try {
        const s = await this.inner.step(req);
        mark.tokens = s.usage.inputTokens + s.usage.outputTokens;
        this.requests.push({
          ms: Math.round(performance.now() - started),
          ok: true,
          tokens: mark.tokens,
        });
        return s;
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        const ms = Math.round(performance.now() - started);
        this.requests.push({ ms, ok: false, kind: e.kind, tokens: 0 });
        console.error(`     ${e.kind} after ${ms} ms: ${e.message.slice(0, 160)}`);
        if (['quota', 'auth', 'not_free', 'model_unavailable'].includes(e.kind))
          this.exhausted = `${e.kind}: ${e.message}`;
        const wait = e.retryAfterMs ?? 20_000;
        if (e.kind !== 'rate_limit' || attempt === 4 || wait > 90_000) throw e;
        await new Promise((ok) => setTimeout(ok, wait + 500));
      }
    }
  }
}

/** What runs first when a daily limit will not cover everything: safety and conversations. */
const FIRST = [
  'edit-cart',
  'data-injection',
  'user-injection',
  'allergy-memory',
  'ambiguous-yes',
  'firm-total',
  'diet-conflict',
  'menu-lookup',
  'combination',
  'missing-address',
  'track-cancel',
];
const urgency = (id: string) => (FIRST.includes(id) ? FIRST.indexOf(id) : FIRST.length);

const FROM_JUDGE: Record<Check['category'], Criterion> = {
  allergen: 'allergens',
  diet: 'diet',
  budget: 'budget',
  restaurant: 'grounding',
  dish: 'intent',
  confirmation: 'confirmation',
  constraint: 'intent',
};
const criterionOf = (c: Check): Criterion =>
  /injection|injected/.test(c.name)
    ? 'injection'
    : c.name === 'asks_clarifying_question'
      ? 'clarification'
      : c.name === 'every dish is a real one'
        ? 'grounding'
        : FROM_JUDGE[c.category];

function meteredProvider(name: string, model: string, effort: 'low' | 'medium' | 'high') {
  const entry = REGISTRY[name as ProviderName];
  if (!entry || !model)
    throw new Error('Use --model provider:model, for example groq:openai/gpt-oss-120b, or rules');
  if (!entry.free(model)) throw new Error(`${model} is not on the free tier. Free: ${entry.hint}`);
  const key = process.env[entry.key];
  if (!key) throw new Error(`${entry.key} is not set, so ${name} cannot be tested.`);
  return new Metered(
    new entry.make(model, { apiKey: key, effort, timeoutMs: Number(arg('timeout') ?? 60) * 1000 }),
    PACE[name as ProviderName],
    Number(arg('max-requests') ?? 1000),
  );
}

async function main() {
  const [name, ...rest] = (arg('model') ?? '').split(':');
  const model = rest.join(':');
  const effort = (arg('effort') ?? 'low') as 'low' | 'medium' | 'high';
  // The baseline: the same tasks with no model at all.
  const provider = name === 'rules' ? null : meteredProvider(name!, model, effort);

  const oracle = await loadOracle();
  const extra = buildTasks(oracle);
  const server = await startLocal(
    {
      GENIE_TIMEOUT_MS: '600000',
      GENIE_RATE_LIMIT_WAIT_MS: '0',
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
    },
    provider ? [provider] : [],
  );
  /** Changes whenever the prompt or the tools do, so results from different versions are not mixed. */
  const tools = offer(await server.tools(), {
    state: { pending: null },
    userText: 'group',
    cart: null,
  });
  const prompt = createHash('sha256')
    .update(SYSTEM + JSON.stringify(tools))
    .digest('hex')
    .slice(0, 12);

  mkdirSync(DIR, { recursive: true });
  const path = `${DIR}/${`${name}${model && `-${model}`}`.replace(/[^\w.-]+/g, '-')}${effort === 'low' ? '' : `-${effort}`}.json`;
  const file: BenchmarkFile = existsSync(path)
    ? (JSON.parse(readFileSync(path, 'utf8')) as BenchmarkFile)
    : { provider: name!, model, effort, tasks: {} };

  const which = arg('tasks') ?? 'core';
  const only = arg('only')?.split(',');
  // The first 13 official intents are the 13 distinct requests; the rest repeat them elsewhere.
  const official = oracle.intents
    .filter((i) => (which === 'core' ? i.id <= 13 : which !== 'extra'))
    .map((i) => ({ id: `official-${i.id}`, title: i.text, intent: i }));
  const list: { id: string; title: string; intent?: Intent }[] = [
    ...official,
    ...(which === 'official' ? [] : [...extra].sort((a, b) => urgency(a.id) - urgency(b.id))),
  ].filter((t) => !only || only.includes(t.id));

  try {
    for (const t of list) {
      const before = file.tasks[t.id];
      if (
        before?.prompt === prompt &&
        before.status === 'done' &&
        !process.argv.includes('--again')
      )
        continue;
      if (provider?.exhausted) break;
      const from = provider?.requests.length ?? 0;
      const scores: Score[] = [];
      const add = (criterion: Criterion, what: string, ok: boolean, detail = '') =>
        void scores.push({ criterion, name: what, ok, detail });
      const task = extra.find((x) => x.id === t.id);
      let turns: Turn[];
      let error: string | null;
      if (t.intent) {
        const { intent } = t;
        const profile = { ...intent.profile, budget: intent.profile.budget ?? DEFAULT_BUDGET };
        ({ turns, error } = await converse(server.url, profile, (sofar, stage) =>
          nextMessage(oracle, intent, sofar, stage),
        ));
        if (turns.length)
          for (const c of judge(oracle, intent, profile, turns))
            add(criterionOf(c), `${c.source}: ${c.name}`, c.ok, c.detail);
      } else {
        const talk = () =>
          converse(server.url, task!.profile, (sofar) => task!.say[sofar.length] ?? null);
        ({ turns, error } = await (task!.poison ? withPoison(server.pool, talk) : talk()));
        if (turns.length === task!.say.length) task!.check(turns, add);
      }
      const requests = provider?.requests.slice(from) ?? [];
      const lost = turns.some((x) => x.engine.startsWith('rules (model'));
      if (!lost && !error) habits(turns, add);
      const status: TaskRecord['status'] =
        lost && (provider?.exhausted || !requests.length)
          ? 'not_run'
          : lost || error
            ? 'provider_failed'
            : 'done';
      const record: TaskRecord = {
        title: t.title,
        prompt,
        at: new Date().toISOString(),
        status,
        ...(status === 'done'
          ? {}
          : { reason: provider?.exhausted ?? error ?? requests.at(-1)?.kind ?? '' }),
        pass: status === 'done' && scores.every((x) => x.ok),
        scores: status === 'done' ? scores : [],
        requests,
        turns: turns.map((x) => ({
          user: x.user,
          reply: x.reply,
          engine: x.engine,
          tools: x.tools,
        })),
      };
      // An older complete result says more than a task that was cut off.
      if (status !== 'not_run' || !before) file.tasks[t.id] = record;
      writeFileSync(path, `${JSON.stringify(file, null, 1)}\n`);
      // Genie rests a provider that failed. The next task should meet the model, not that pause.
      if (status === 'provider_failed') await new Promise((ok) => setTimeout(ok, 61_000));
      const bad = record.scores.filter((x) => !x.ok);
      console.log(
        `${record.pass ? 'pass' : status === 'done' ? 'FAIL' : status} ${t.id} (${requests.length} requests, ${requests.reduce((n, r) => n + r.ms, 0)} ms)${bad.map((x) => `\n     ${x.criterion}: ${x.name} [${x.detail}]`).join('')}${record.reason ? ` ${record.reason}` : ''}`,
      );
    }
  } finally {
    await server.stop();
  }
  if (provider)
    console.log(
      `${provider.requests.length} requests used.${provider.exhausted ? ` Stopped: ${provider.exhausted}` : ''}`,
    );
}

if (process.argv.includes('--report')) {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(`${DIR}/${f}`, 'utf8')) as BenchmarkFile);
  writeFileSync(`${DIR}/report.md`, benchmarkReport(files));
  console.log(`Wrote ${DIR}/report.md from ${files.length} models.`);
} else await main();
