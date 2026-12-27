/**
 * End-to-end evaluation: `npm run eval [-- --only 1,5] [--url https://host [--signup]] [--out name] [--llm]`.
 *
 * By default it runs in deterministic mode: the rules engine answers, and no key, provider or
 * download of a model is involved. With --llm the configured free providers answer instead.
 *
 * With --url it talks to a deployed server. That needs its EVAL_TOKEN_SECRET, or --signup to use
 * ordinary accounts instead, and then rests between intents to stay within the sign-up limit.
 *
 * For each official intent it asks the running server for a fresh evaluation token, talks to Genie
 * over HTTP as a user would (Genie in turn calls the real MCP endpoint and database), then judges the
 * resulting cart and order against the raw dataset. Nothing here can influence the agent's answers.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig } from '../src/config.js';
import { planProviders } from '../src/agent/providers/index.js';
import { createPool, migrate, tx } from '../src/db.js';
import { DATASET, type Intent } from '../src/ingest/dataset.js';
import { converse, DEFAULT_BUDGET, startLocal } from './client.js';
import { judge, type Profile } from './judge.js';
import { loadOracle } from './oracle.js';
import { nextMessage } from './user.js';
import { summarise, toMarkdown, type IntentResult } from './report.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const oracle = await loadOracle();
const remote = arg('url');
/** Without --llm no key is read and no provider is contacted, whatever the environment holds. */
const useModel = process.argv.includes('--llm');
if (useModel && !remote) {
  const { plan } = planProviders(loadConfig({ ...process.env, NODE_ENV: 'test' }));
  if (!plan.length)
    throw new Error('--llm needs GROQ_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY. None is set.');
}
const signup = process.argv.includes('--signup');
const server = remote
  ? { url: remote.replace(/\/$/, ''), stop: () => Promise.resolve() }
  : await startLocal(
      useModel
        ? // A run of 40 intents meets the limits per minute that one person hardly ever does.
          {
            GENIE_RATE_LIMIT_WAIT_MS: process.env.GENIE_RATE_LIMIT_WAIT_MS ?? '70000',
            GENIE_TIMEOUT_MS: process.env.GENIE_TIMEOUT_MS ?? '240000',
          }
        : { GENIE_LLM_PROVIDER: 'rules' },
    );

async function run(intent: Intent): Promise<IntentResult> {
  const profile: Profile = { ...intent.profile, budget: intent.profile.budget ?? DEFAULT_BUDGET };
  const { turns, error } = await converse(
    server.url,
    profile,
    (sofar, stage) => nextMessage(oracle, intent, sofar, stage),
    signup,
  );
  const checks = turns.length ? judge(oracle, intent, profile, turns) : [];
  return {
    id: intent.id,
    profile,
    text: intent.text,
    expect: intent.expect,
    turns,
    checks,
    error,
    pass: !error && checks.length > 0 && checks.every((c) => c.ok),
    official_pass:
      !error && checks.length > 0 && checks.every((c) => c.ok || c.source === 'request'),
  };
}

/** Keeps full local runs in the application's own database, so results can be compared over time. */
async function record(summary: { engines: string[] }, all: IntentResult[]) {
  const pool = createPool(loadConfig({ ...process.env, NODE_ENV: 'test' }));
  try {
    await migrate(pool);
    await tx(pool, async (c) => {
      const { rows } = await c.query(
        'INSERT INTO eval_runs (engine, started_at, summary) VALUES ($1,$2,$3) RETURNING id',
        [summary.engines.join(', '), startedAt, JSON.stringify(summary)],
      );
      await c.query(
        `INSERT INTO eval_results (run_id, intent_id, passed, detail)
         SELECT $1, r->>'id', (r->>'pass')::boolean, r FROM jsonb_array_elements($2::jsonb) r`,
        [rows[0].id, JSON.stringify(all)],
      );
    });
  } finally {
    await pool.end();
  }
}

const startedAt = new Date();
const only = arg('only')?.split(',').map(Number);
const intents = oracle.intents.filter((i) => !only || only.includes(i.id));
const results: IntentResult[] = [];
try {
  // One at a time, so latency figures are not distorted by the run itself.
  for (const i of intents) {
    results.push(await run(i));
    if (remote) await new Promise((ok) => setTimeout(ok, 1500));
  }
} finally {
  await server.stop();
}

const summary = summarise(results, {
  target: remote ? new URL(remote).host : 'local server, own database',
  users: signup ? 'ordinary sign-up' : 'evaluation token',
  dataset_sha256: DATASET.sha256,
  at: startedAt.toISOString(),
});
if (!only) {
  // A bare name lands in evals/results; a path is used as given.
  const out = resolve('evals/results', arg('out') ?? (useModel ? 'latest-llm' : 'latest'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.json`, `${JSON.stringify({ summary, results }, null, 2)}\n`);
  writeFileSync(`${out}.md`, toMarkdown(summary, results));
  if (!remote) await record(summary, results);
}
if (only || process.argv.includes('--verbose'))
  for (const r of results) {
    console.log(`\n#${r.id} ${JSON.stringify(r.profile)}`);
    for (const t of r.turns)
      console.log(`> ${t.user}\n${t.reply}\n  [${t.tools.map((x) => x.name).join(', ')}]`);
  }
for (const r of results.filter((x) => !x.pass))
  console.log(
    `FAIL #${r.id} "${r.text}" ${r.error ?? ''}\n${r.checks
      .filter((c) => !c.ok)
      .map((c) => `   ${c.source}: ${c.name} (${c.detail})`)
      .join('\n')}`,
  );
console.log(
  `${summary.passed}/${summary.total} intents pass every check; ${summary.official_passed}/${summary.total} meet the dataset's expectations and all safety checks. Engine: ${summary.engines.join(', ')}. Median ${summary.latency_ms.median} ms per intent.`,
);
process.exitCode = summary.passed === summary.total ? 0 : 1;
