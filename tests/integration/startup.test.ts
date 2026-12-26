import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createPool } from '../../src/db.js';
import { buildApp } from '../../src/http/app.js';
import type { Loose } from '../helpers.js';

const base = process.env.TEST_DATABASE_URL ?? 'postgres://twiggy:twiggy@localhost:5432/twiggy_test';
const name = `twiggy_test_${randomBytes(6).toString('hex')}`;
const admin = createPool(loadConfig({ DATABASE_URL: base }));
beforeAll(() => admin.query(`CREATE DATABASE ${name}`));
afterAll(async () => {
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
});

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as AddressInfo;
  s.close();
  return port;
}

/** The real program in its own process, set up like a free host: empty database, no provider key. */
async function boot() {
  const port = await freePort();
  const url = new URL(base);
  url.pathname = `/${name}`;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: url.href,
      SEED_ON_START: 'true',
      EVAL_TOKEN_ENABLED: 'true',
      EVAL_TOKEN_SECRET: 'only-for-this-test',
    },
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: (await r.json()) as Loose };
  };
  const deadline = Date.now() + 40_000;
  while (!(await call('/health').catch(() => null))) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Did not start: ${log}`);
    await new Promise((ok) => setTimeout(ok, 100));
  }
  const stop = async () => {
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    return code as number;
  };
  return { call, stop, log: () => log };
}

describe('a first start', () => {
  it('sets up an empty database, takes an order without any key, and survives a restart', async () => {
    const first = await boot();
    expect(first.log()).toContain('Loaded the catalogue: 3000 dishes.');
    const profile = { diet: 'veg', allergens: ['peanut'], city: 'Pune', budget: 500 };
    expect((await first.call('/api/eval/token', profile)).status).toBe(401);
    const { token } = (
      await first.call('/api/eval/token', profile, { 'x-eval-secret': 'only-for-this-test' })
    ).body;
    const auth = { authorization: `Bearer ${token}` };
    expect((await first.call('/api/genie', undefined, auth)).body.engine).toBe('rules');
    const { id } = (await first.call('/api/genie/conversations', {}, auth)).body;
    const say = (text: string) =>
      first.call(`/api/genie/conversations/${id}/messages`, { text }, auth);
    expect((await say('order a paneer dish under 400')).body.reply).toMatch(/Shall I place/);
    expect((await say('yes')).body.reply).toMatch(/Order placed/);
    expect(await first.stop()).toBe(0);

    const second = await boot();
    expect(second.log()).not.toContain('Loaded the catalogue');
    expect((await second.call('/api/orders', undefined, auth)).body.orders).toHaveLength(1);
    expect(await second.stop()).toBe(0);
  }, 90_000);
});

it('reports a lost database without saying anything about it', async () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: `postgres://nobody:hidden-password@127.0.0.1:${await freePort()}/gone`,
  });
  const pool = createPool(config);
  const app = await buildApp(config, pool);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'a@example.com', password: 'long enough password' },
  });
  expect((await app.inject('/health')).statusCode).toBe(503);
  expect(login.statusCode).toBe(500);
  expect(login.body).not.toMatch(/hidden-password|ECONNREFUSED|127\.0\.0\.1|at .*\.ts/);
  await app.close();
  await pool.end();
});
