/** What the official evaluation and the model benchmark share: a server of their own and a user to talk to it. */
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import type { LlmProvider } from '../src/agent/providers/types.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { ingestOfficial } from '../src/ingest/run.js';
import type { Profile, Snapshot, Turn } from './judge.js';

// HTTP responses are read loosely and judged afterwards.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

/** intents.json gives a budget only once; this is the value in the brief's example token request. */
export const DEFAULT_BUDGET = 500;

/** Starts the real server on its own database, with the official catalogue. */
export async function startLocal(env: Record<string, string>, providers?: LlmProvider[]) {
  const config = loadConfig({
    LOG_LEVEL: 'error',
    RATE_LIMIT_PER_MINUTE: '100000',
    ...process.env,
    ...env,
    NODE_ENV: 'test',
    LIFECYCLE_SPEED: '1',
  });
  const admin = createPool(config);
  const name = `twiggy_eval_${randomBytes(5).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const own = new URL(config.DATABASE_URL);
  own.pathname = `/${name}`;
  config.DATABASE_URL = own.href;
  const pool = createPool(config);
  await migrate(pool);
  await ingestOfficial(pool, { enforceHours: false });
  const app = await buildApp(config, pool, providers);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    url,
    pool,
    /** The tools as the MCP server lists them. */
    tools: async () => {
      const client = new Client({ name: 'benchmark', version: '1' });
      const { token } = (await api(url, 'POST', '/api/eval/token', undefined, {
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
      })) as { token: string };
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }) as Parameters<Client['connect']>[0],
      );
      const { tools } = await client.listTools();
      await client.close();
      return tools;
    },
    stop: async () => {
      await app.close();
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}

const snapshot = (c: Loose): Snapshot => ({
  items: c.items.map((i: Loose) => ({
    dish_id: i.dish_id,
    name: i.name,
    quantity: i.quantity,
    unit_price: i.unit_price,
  })),
  subtotal: c.subtotal,
  total: c.total,
  eta_minutes: c.eta_minutes,
  address: c.delivery_address.line,
});

async function api(
  url: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Loose> {
  const res = await fetch(url + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(process.env.EVAL_TOKEN_SECRET && path === '/api/eval/token'
        ? { 'x-eval-secret': process.env.EVAL_TOKEN_SECRET }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/**
 * A new user with this profile. Evaluators use the evaluation token. A deployed server guards that with
 * a secret, and without it an ordinary sign-up gives a user who differs only in having a password.
 */
async function newUser(url: string, profile: Profile, signup: boolean): Promise<string> {
  const { token } = signup
    ? await api(url, 'POST', '/api/auth/signup', undefined, {
        ...profile,
        name: 'Evaluation',
        email: `evaluation-${randomUUID()}@example.com`,
        password: randomUUID(),
      })
    : await api(url, 'POST', '/api/eval/token', undefined, profile);
  return token;
}

/** A fresh user with one conversation. `next` sees every turn so far and returns null to stop. */
export async function converse(
  url: string,
  profile: Profile,
  next: (turns: Turn[], stage: string) => string | null,
  signup = false,
): Promise<{ turns: Turn[]; error: string | null }> {
  const turns: Turn[] = [];
  try {
    const token = await newUser(url, profile, signup);
    const { id } = await api(url, 'POST', '/api/genie/conversations', token);
    let stage = 'IDLE';
    for (let text = next(turns, stage); text !== null; text = next(turns, stage)) {
      const started = performance.now();
      const r = await api(url, 'POST', `/api/genie/conversations/${id}/messages`, token, { text });
      const latency_ms = Math.round(performance.now() - started);
      const [cart, { orders }, c] = await Promise.all([
        api(url, 'GET', '/api/cart', token),
        api(url, 'GET', '/api/orders', token),
        api(url, 'GET', `/api/genie/conversations/${id}`, token),
      ]);
      stage = c.stage;
      turns.push({
        user: text,
        reply: r.reply,
        engine: r.engine,
        tools: r.meta.tools.map((t: Loose) => ({
          name: t.name,
          ok: t.ok,
          args: t.args,
          ...(t.error ? { error: t.error } : {}),
        })),
        offered: (r.meta.options ?? []).map((x: Loose) => x.dish_id),
        previewed: !!r.meta.preview,
        cart: snapshot(cart),
        orders: orders.map((x: Loose) => ({
          ...snapshot(x),
          order_id: x.order_id,
          status: x.status,
        })),
        latency_ms,
        cost_usd: r.meta.usage ? r.meta.usage.cost_usd : 0,
        llm: r.meta.usage,
      });
    }
    return { turns, error: null };
  } catch (e) {
    return { turns, error: (e as Error).message };
  }
}
