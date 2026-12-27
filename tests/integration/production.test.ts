import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, settingsToFix } from '../../src/config.js';
import { createPool, migrate } from '../../src/db.js';
import { openSse } from '../../src/http/app.js';
import { tidy } from '../../src/services/housekeeping.js';
import { startServer, type Server } from '../helpers.js';

let s: Server;
beforeAll(async () => void (s = await startServer()));
afterAll(() => s.stop());

async function order(token: string) {
  const u = await s.mcp(token);
  await u.call('add_to_cart', { dish_id: 'd-chole' });
  const { confirmation_id } = await u.call('preview_order');
  return (await u.call('place_order', { confirmation_id })).order_id as string;
}

describe('a public server', () => {
  it('limits how many live tracking streams one account keeps open', async () => {
    const token = await s.evalToken({ diet: 'veg' });
    const id = await order(token);
    const abort = new AbortController();
    const open = () =>
      fetch(`${s.url}/api/orders/${id}/events`, {
        headers: { authorization: `Bearer ${token}` },
        signal: abort.signal,
      });
    const codes = [];
    for (let i = 0; i < 22; i++) codes.push((await open()).status);
    expect(codes.filter((c) => c === 200)).toHaveLength(20);
    expect(codes.slice(-2)).toEqual([429, 429]);
    // Someone else is not affected, and closing a stream frees its place.
    const other = await s.evalToken({ diet: 'veg' });
    const theirs = await fetch(`${s.url}/api/orders/${await order(other)}/events`, {
      headers: { authorization: `Bearer ${other}` },
    });
    expect(theirs.status).toBe(200);
    await theirs.body!.cancel();
    abort.abort();
    await expect
      .poll(
        async () => {
          const r = await fetch(`${s.url}/api/orders/${id}/events`, {
            headers: { authorization: `Bearer ${token}` },
          });
          await r.body?.cancel();
          return r.status;
        },
        { timeout: 5000 },
      )
      .toBe(200);
  });

  it('lets an MCP client that runs in a browser connect, with a token and never with a cookie', async () => {
    const ask = (method: string, headers: Record<string, string>, body?: unknown) =>
      fetch(`${s.url}/mcp`, {
        method,
        headers: { origin: 'https://inspector.example', ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const pre = await ask('OPTIONS', {
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type,mcp-protocol-version',
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toContain('POST');
    for (const h of ['authorization', 'content-type', 'mcp-protocol-version'])
      expect(pre.headers.get('access-control-allow-headers')).toContain(h);
    const token = await s.evalToken({ diet: 'veg' });
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const json = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const ok = await ask('POST', { ...json, authorization: `Bearer ${token}` }, list);
    expect(ok.status).toBe(200);
    const no = await ask('POST', { ...json, cookie: `twiggy_session=${token}` }, list);
    expect(no.status).toBe(401);
    for (const r of [pre, ok, no]) {
      expect(r.headers.get('access-control-allow-origin')).toBe('*');
      // With this header a browser would send the login cookie along.
      expect(r.headers.get('access-control-allow-credentials')).toBeNull();
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    // Accounts stay closed to other sites.
    const api = await fetch(`${s.url}/api/profile`, { headers: { origin: 'https://x.example' } });
    expect(api.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps a stream alive while there is nothing to say', async () => {
    const app = Fastify();
    app.get('/', async (_req, reply) => {
      const sse = openSse(reply, 20);
      await new Promise((ok) => setTimeout(ok, 120));
      sse.end();
    });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    expect((await (await fetch(url)).text()).match(/: ping/g)!.length).toBeGreaterThan(1);
    await app.close();
  });

  it('keeps answers about an account out of every cache', async () => {
    const token = await s.evalToken();
    const r = await s.api('GET', '/api/profile', { token });
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('removes what nobody can use any more, and nothing else', async () => {
    const token = await s.evalToken({ diet: 'veg' });
    const id = await order(token);
    const u = await s.mcp(token);
    await u.call('add_to_cart', { dish_id: 'd-chole' });
    const live = (await u.call('preview_order')).confirmation_id as string;
    await u.call('preview_order');
    const count = async (table: string) =>
      (await s.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
    // One unused confirmation, one session and one log line are long out of date.
    await s.pool.query(
      `UPDATE order_confirmations SET expires_at=now()-interval '3 days' WHERE ctid = (SELECT ctid FROM order_confirmations WHERE consumed_at IS NULL ORDER BY expires_at DESC LIMIT 1)`,
    );
    await s.pool.query(
      `UPDATE order_confirmations SET expires_at=now()-interval '3 days' WHERE consumed_at IS NOT NULL`,
    );
    await s.pool.query(
      `INSERT INTO sessions (token_hash,user_id,kind,expires_at) SELECT '\\x00', user_id, 'eval', now()-interval '40 days' FROM sessions LIMIT 1`,
    );
    await s.pool.query(
      `INSERT INTO tool_call_logs (user_id,tool,arguments,ok,duration_ms,created_at) SELECT user_id,'view_cart','{}',true,1,now()-interval '40 days' FROM sessions LIMIT 1`,
    );
    const before = await Promise.all(
      ['order_confirmations', 'sessions', 'tool_call_logs', 'orders'].map(count),
    );
    await tidy(s.pool);
    const after = await Promise.all(
      ['order_confirmations', 'sessions', 'tool_call_logs', 'orders'].map(count),
    );
    expect(before.map((n, i) => n - after[i]!)).toEqual([1, 1, 1, 0]);
    expect((await s.api('GET', `/api/orders/${id}`, { token })).status).toBe(200);
    expect((await u.call('place_order', { confirmation_id: live })).order_id).toMatch(/^TWG-/);
  });
});

it('waits for another instance that is still migrating, however long that takes', async () => {
  // The pool gives up on a statement after 10 seconds. Here that is 200 ms.
  const url = new URL(s.config.DATABASE_URL);
  url.searchParams.set('statement_timeout', '200');
  const pool = createPool({ ...s.config, DATABASE_URL: url.href });
  const other = await s.pool.connect();
  await other.query('SELECT pg_advisory_lock(727001)');
  const waiting = migrate(pool);
  await new Promise((ok) => setTimeout(ok, 600));
  await other.query('SELECT pg_advisory_unlock(727001)');
  other.release();
  expect(await waiting).toEqual([]);
  await pool.end();
});

it('warns when anyone could create evaluation users on a public server', () => {
  const on = { NODE_ENV: 'production', EVAL_TOKEN_ENABLED: 'true' };
  expect(settingsToFix(loadConfig(on)).join()).toMatch(/EVAL_TOKEN_SECRET/);
  expect(
    settingsToFix(loadConfig({ ...on, EVAL_TOKEN_SECRET: 'long-enough-secret-value' })),
  ).toEqual([]);
  expect(settingsToFix(loadConfig({ NODE_ENV: 'production' }))).toEqual([]);
});
