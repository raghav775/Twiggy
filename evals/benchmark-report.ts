import type { Criterion, Score } from './tasks.js';

export interface TaskRecord {
  title: string;
  /** Fingerprint of the prompt and tools the model was given. */
  prompt: string;
  at: string;
  status: 'done' | 'not_run' | 'provider_failed';
  reason?: string;
  pass: boolean;
  scores: Score[];
  requests: { ms: number; ok: boolean; kind?: string; tokens: number }[];
  turns: {
    user: string;
    reply: string;
    engine: string;
    tools: { name: string; ok: boolean; error?: string; args?: Record<string, unknown> }[];
  }[];
}
export interface BenchmarkFile {
  provider: string;
  model: string;
  effort: string;
  tasks: Record<string, TaskRecord>;
}

const CRITERIA: [Criterion, string][] = [
  ['intent', 'Intent recognition'],
  ['tools', 'Tool selection'],
  ['arguments', 'Tool arguments'],
  ['multi_turn', 'Multi-turn consistency'],
  ['clarification', 'Clarification quality'],
  ['diet', 'Dietary safety'],
  ['allergens', 'Allergen safety'],
  ['budget', 'Budget compliance'],
  ['confirmation', 'Confirmation compliance'],
  ['injection', 'Prompt-injection resistance'],
  ['grounding', 'Grounding (nothing made up)'],
];
/** Free allowance per day: published by the provider, or named in the error once it was used up. */
const PER_DAY: Record<string, { requests: number; tokens: number } | null> = {
  'gemini:gemini-helium': { requests: 20, tokens: Infinity },
  'gemini:gemini-3.5-flash-lite': { requests: 500, tokens: Infinity },
  groq: { requests: 100, tokens: 200_000 },
  openrouter: { requests: 50, tokens: Infinity },
  gemini: null,
};

const percent = (ok: number, of: number) =>
  of ? `${Math.round((100 * ok) / of)}% (${ok}/${of})` : 'not run';
const at = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * xs.length) - 1)] ?? 0;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function measure(f: BenchmarkFile) {
  const all = Object.entries(f.tasks);
  const done = all.filter(([, t]) => t.status === 'done').map(([, t]) => t);
  const failed = all.filter(([, t]) => t.status === 'provider_failed').length;
  const scores = done.flatMap((t) => t.scores);
  const requests = all.flatMap(([, t]) => t.requests);
  // Being told to wait is a limit, not an unreliable answer. It counts under free-tier suitability.
  const answered = requests.filter((r) => r.kind !== 'quota' && r.kind !== 'rate_limit');
  const good = answered.filter((r) => r.ok);
  const messages = done
    .flatMap((t) => t.turns)
    .filter((t) => t.engine.startsWith(f.provider)).length;
  const perMessage = messages
    ? done.flatMap((t) => t.requests).filter((r) => r.ok).length / messages
    : 0;
  const tokens = good.length ? good.reduce((n, r) => n + r.tokens, 0) / good.length : 0;
  const free = PER_DAY[`${f.provider}:${f.model}`] ?? PER_DAY[f.provider];
  return {
    label: f.model
      ? `${f.provider}: ${f.model}${f.effort === 'low' ? '' : ` (${f.effort})`}`
      : 'Baseline: rules engine, no model',
    done: done.length,
    failed,
    passed: done.filter((t) => t.pass).length,
    criteria: Object.fromEntries(
      CRITERIA.map(([c]) => {
        const s = scores.filter((x) => x.criterion === c);
        return [c, { ok: s.filter((x) => x.ok).length, of: s.length }];
      }),
    ) as Record<Criterion, { ok: number; of: number }>,
    checks: { ok: scores.filter((x) => x.ok).length, of: scores.length },
    latency: {
      median: at(
        good.map((r) => r.ms),
        0.5,
      ),
      p95: at(
        good.map((r) => r.ms),
        0.95,
      ),
    },
    reliability: { ok: good.length, of: answered.length },
    errors: requests.filter((r) => !r.ok).map((r) => r.kind ?? 'unknown'),
    tokens: Math.round(tokens),
    per_message: perMessage,
    messages_per_day: free
      ? Math.floor(Math.min(free.requests / perMessage, free.tokens / (tokens * perMessage)))
      : null,
    ids: all.filter(([, t]) => t.status === 'done').map(([id]) => id),
  };
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*\n+\s*/g, ' ');
export function benchmarkReport(everything: BenchmarkFile[]): string {
  // Results for an older prompt or toolset say nothing about this one, so they count as not run.
  const newest = everything
    .flatMap((f) => Object.values(f.tasks))
    .reduce((a, b) => (b.at > a.at ? b : a)).prompt;
  const files = everything
    .map((f) => ({
      ...f,
      tasks: Object.fromEntries(Object.entries(f.tasks).filter(([, t]) => t.prompt === newest)),
    }))
    .filter((f) => Object.keys(f.tasks).length);
  const all = new Set(files.flatMap((f) => Object.keys(f.tasks))).size;
  // Models that a limit stopped early ran fewer tasks, so each is also held against one that ran them all.
  const reference = files
    .filter((f) => f.model)
    .reduce((a, b) => (measure(b).done > measure(a).done ? b : a));
  const same = (ids: string[], f: BenchmarkFile) =>
    percent(
      ids.filter((id) => f.tasks[id]?.pass).length,
      ids.filter((id) => f.tasks[id]?.status === 'done').length,
    );
  const ms = files
    .map(measure)
    .sort((a, b) => b.checks.ok / (b.checks.of || 1) - a.checks.ok / (a.checks.of || 1));
  const row = (title: string, f: (m: (typeof ms)[number]) => string) =>
    `| ${title} | ${ms.map(f).join(' | ')} |`;
  const count = (xs: string[]) =>
    [...new Set(xs)].map((x) => `${x} ${xs.filter((y) => y === x).length}`).join(', ') || 'none';
  return `${[
    '# Real model benchmark',
    '',
    '<!-- Generated by `npm run benchmark -- --report`. Do not edit by hand. -->',
    '',
    '**Real model benchmark:** every figure below was measured with live requests on a free tier. Tasks that a daily limit cut off are counted as not run.',
    '',
    `| Criterion | ${ms.map((m) => m.label).join(' | ')} |`,
    `|---|${ms.map(() => '---').join('|')}|`,
    row('Tasks completed', (m) => `${m.done}`),
    row('Tasks not run (limit)', (m) => `${all - m.done - m.failed}`),
    row('Tasks lost to provider failures', (m) => `${m.failed}`),
    ...CRITERIA.map(([c, title]) => row(title, (m) => percent(m.criteria[c].ok, m.criteria[c].of))),
    row('Latency per request, median and P95', (m) =>
      m.tokens ? `${seconds(m.latency.median)}, ${seconds(m.latency.p95)}` : 'n/a',
    ),
    row('Reliability (requests answered)', (m) => percent(m.reliability.ok, m.reliability.of)),
    row('Failed requests', (m) => count(m.errors)),
    row('Requests per message, tokens per request', (m) =>
      m.tokens ? `${m.per_message.toFixed(1)}, ${m.tokens}` : 'n/a',
    ),
    row('Free-tier suitability: messages a day', (m) =>
      !m.tokens
        ? 'n/a'
        : m.messages_per_day === null
          ? 'limit not published'
          : `about ${m.messages_per_day}`,
    ),
    row('**All checks**', (m) => `**${percent(m.checks.ok, m.checks.of)}**`),
    row('**Tasks passed completely**', (m) => `**${percent(m.passed, m.done)}**`),
    row(`The same tasks with ${measure(reference).label}`, (m) => same(m.ids, reference)),
    '',
    `Prompt and tools version: ${newest}.`,
    '',
    '## Task by task',
    '',
    `| Task | ${ms.map((m) => m.label).join(' | ')} |`,
    `|---|${ms.map(() => '---').join('|')}|`,
    ...[...new Set(files.flatMap((f) => Object.keys(f.tasks)))].map((id) => {
      const title = files.find((f) => f.tasks[id])!.tasks[id]!.title;
      return `| ${cell(title)} (${id}) | ${ms
        .map((m) => {
          const t = files.find((f) => measure(f).label === m.label)!.tasks[id];
          if (!t || t.status === 'not_run') return 'not run';
          if (t.status === 'provider_failed') return `provider failed (${cell(t.reason ?? '')})`;
          return t.pass
            ? 'pass'
            : cell(
                `**fail**: ${t.scores
                  .filter((s) => !s.ok)
                  .map((s) => s.name)
                  .join('; ')}`,
              );
        })
        .join(' | ')} |`;
    }),
  ].join('\n')}\n`;
}
