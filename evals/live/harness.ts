/** What the live checks share: one place that runs a check, one that talks to the server, one that writes the report. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// HTTP responses are read loosely and judged by the checks.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = any;
/** PASS and FAIL are only ever given to a check that ran. */
export type Status = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT TESTED';
export interface Result {
  area: string;
  name: string;
  status: Status;
  detail: string;
  ms: number;
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
export const URL_ = (arg('url') ?? '').replace(/\/$/, '');
if (!/^https?:\/\//.test(URL_)) throw new Error('Say which server to check: --url https://host');

/** Results of a trial on this machine never land beside those of a deployed server. */
export const OUT = /\/\/(?:localhost|127\.)/.test(URL_)
  ? 'evals/results/tmp/live'
  : 'evals/results/live';

/** A pause before every request, because the server under test may be a small free one with real visitors. */
const PAUSE_MS = Number(arg('pause') ?? 150);
export const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

export const results: Result[] = [];
export function record(area: string, name: string, status: Status, detail: string, ms = 0) {
  results.push({ area, name, status, detail, ms });
  console.log(`${status.padEnd(10)} ${area}: ${name}${detail ? ` (${detail})` : ''}`);
}
/** Runs one check. It fails when it throws, and says what it saw when it does not. */
export async function check(area: string, name: string, run: () => Promise<string | void>) {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    const seen = await run();
    record(area, name, 'PASS', seen ?? '', ms());
  } catch (e) {
    if (e instanceof Unreachable) return record(area, name, 'BLOCKED', e.message, ms());
    record(area, name, 'FAIL', (e as Error).message.replace(/\s+/g, ' ').slice(0, 400), ms());
  }
}
/** Something on this side, such as a firewall, kept the request from reaching the server. */
export class Unreachable extends Error {}
export function expect(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function same(actual: unknown, wanted: unknown, what: string) {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(wanted)];
  expect(a === b, `${what}: expected ${b}, got ${a?.slice(0, 300)}`);
}

export interface Reply {
  status: number;
  headers: Headers;
  body: Loose;
  text: string;
  ms: number;
}
export async function http(
  method: string,
  path: string,
  o: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  await sleep(PAUSE_MS);
  const started = performance.now();
  const payload = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  const res = await fetch(URL_ + path, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(150_000),
    headers: {
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...o.headers,
    },
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await res.text();
  let body: Loose = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not every answer is JSON. The checks look at `text` then.
  }
  const ms = Math.round(performance.now() - started);
  return { status: res.status, headers: res.headers, body, text, ms };
}

/** An account that belongs to this run alone. example.com cannot receive mail, so nobody is contacted. */
export async function signUp(profile: Record<string, unknown> = {}) {
  const email = `live-audit-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const r = await http('POST', '/api/auth/signup', {
    body: {
      name: 'Live Audit',
      email,
      password,
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
      address: '12 MG Road',
      ...profile,
    },
  });
  expect(r.status === 201, `signup answered ${r.status} ${r.text.slice(0, 200)}`);
  return {
    email,
    password,
    token: r.body.token as string,
    expires_at: r.body.expires_at as string,
  };
}

export function save(name: string, extra: Record<string, unknown> = {}) {
  const count = (s: Status) => results.filter((r) => r.status === s).length;
  const summary = {
    target: URL_,
    at: new Date().toISOString(),
    pass: count('PASS'),
    fail: count('FAIL'),
    blocked: count('BLOCKED'),
    not_tested: count('NOT TESTED'),
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(
    `${OUT}/${name}.json`,
    `${JSON.stringify({ summary, ...extra, results }, null, 2)}\n`,
  );
  console.log(
    `\n${summary.pass} passed, ${summary.fail} failed, ${summary.blocked} blocked, ${summary.not_tested} not tested on ${URL_}`,
  );
  process.exitCode = summary.fail ? 1 : 0;
}
