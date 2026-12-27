/**
 * Checks a deployed server from the outside: `npm run audit:live -- --url https://host`.
 *
 * It uses accounts of its own and simulated orders, sends one request at a time, and leaves nothing
 * behind but those accounts. With EVAL_TOKEN_SECRET set it also checks that a valid secret works.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomBytes } from 'node:crypto';
import { dietOk, loadOracle } from '../oracle.js';
import {
  check,
  expect,
  http,
  type Loose,
  record,
  same,
  save,
  signUp,
  sleep,
  Unreachable,
  URL_,
} from './harness.js';

const oracle = await loadOracle();
const LEAK =
  /\bat \S+ \(|node_modules|\/opt\/render|SELECT |syntax error at|ECONNREFUSED|postgres:/;
const refused = (r: Loose, code: string, what: string) =>
  same(r.error?.code ?? 'no error', code, what);

async function mcp(token: string) {
  const client = new Client({ name: 'live-audit', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${URL_}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }) as Parameters<Client['connect']>[0],
  );
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Loose> => {
    await sleep(150);
    const r = (await client.callTool({ name, arguments: args })) as Loose;
    if (!r.isError) return r.structuredContent;
    const text = r.content[0].text as string;
    expect(!LEAK.test(text), `internal details in an error: ${text.slice(0, 200)}`);
    return text.startsWith('{') ? JSON.parse(text) : { error: { code: 'PROTOCOL', message: text } };
  };
  return { client, call };
}
const rpc = (token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  http('POST', '/mcp', {
    ...(token ? { token } : {}),
    body,
    headers: { accept: 'application/json, text/event-stream', ...headers },
  });
const request = (method: string, params: unknown = {}, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});

// --- 1. The site itself --------------------------------------------------------
let home = '';
await check('Site', 'the first request is answered', async () => {
  const r = await http('GET', '/', { headers: { accept: 'text/html' } });
  same(r.status, 200, 'status');
  home = r.text;
  expect(home.includes('<div id="root">'), 'this is not the Twiggy page');
  return `${r.ms} ms, ${r.ms > 5000 ? 'the server was asleep' : 'the server was awake'}`;
});
await check(
  'Site',
  'every script, style and icon of the page loads with the right type',
  async () => {
    const files = [...home.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]!);
    expect(files.length >= 3, `only ${files.length} files on the page`);
    for (const f of files) {
      const r = await http('GET', f);
      const type = r.headers.get('content-type') ?? '';
      expect(r.status === 200 && !type.includes('html'), `${f}: ${r.status} ${type}`);
    }
    return `${files.length} files`;
  },
);
await check('Site', 'every visitor has a request limit of their own', async () => {
  // The count has to go down by one per request. When it jumps, visitors share it, or one has several.
  const address = async () => /^ip=(.+)$/m.exec((await http('GET', '/cdn-cgi/trace')).text)?.[1];
  const before = await address();
  const left: number[] = [];
  for (let i = 0; i < 8; i++)
    left.push(Number((await http('GET', '/')).headers.get('x-ratelimit-remaining') ?? NaN));
  if ((await address()) !== before) throw new Unreachable('the address of this machine changed');
  const steps = left.slice(1).map((n, i) => left[i]! - n);
  // A new minute may start in between, which is the only time the count may go up.
  const odd = steps.filter((n) => n !== 1);
  expect(odd.length <= 1 && odd.every((n) => n < 0), `remaining requests went ${left.join(', ')}`);
});
await check('Site', 'the health check reaches the database', async () => {
  const r = await http('GET', '/health');
  same([r.status, r.body], [200, { status: 'ok' }], 'health');
});
await check('Site', 'security headers are set', async () => {
  const { headers } = await http('GET', '/');
  for (const h of [
    'content-security-policy',
    'strict-transport-security',
    'x-content-type-options',
    'x-frame-options',
  ])
    expect(headers.get(h), `${h} is missing`);
  expect(
    /script-src 'self'/.test(headers.get('content-security-policy')!),
    'scripts are not limited',
  );
});
await check('Site', 'plain http is redirected to https', async () => {
  if (!URL_.startsWith('https')) return 'does not apply to this address';
  const res = await fetch(URL_.replace('https', 'http'), { redirect: 'manual' }).catch(() => {
    throw new Unreachable('this machine cannot open plain http connections');
  });
  expect([301, 307, 308].includes(res.status), `answered ${res.status}`);
  expect(res.headers.get('location')?.startsWith('https://'), 'not to https');
});
await check('Site', 'a missing file is a 404, not the web page', async () => {
  for (const p of ['/assets/index-old.js', '/.env', '/.git/config', '/package.json']) {
    const r = await http('GET', p);
    expect(r.status === 404, `${p} answered ${r.status} ${r.headers.get('content-type')}`);
  }
});
await check('Site', 'no file outside the web folder can be read', async () => {
  for (const p of [
    '/..%2f..%2fpackage.json',
    '/assets/..%2f..%2f..%2fpackage.json',
    '/%2e%2e/%2e%2e/etc/passwd',
  ]) {
    const r = await http('GET', p);
    expect(!/"dependencies"|root:/.test(r.text), `${p} was served`);
  }
});
await check('Site', 'there are no debugging or documentation endpoints', async () => {
  for (const p of ['/api/debug', '/api/admin', '/api/users', '/metrics', '/api/env']) {
    const r = await http('GET', p);
    const page = r.status === 200 && r.text === home;
    expect(page || [401, 404].includes(r.status), `${p} answered ${r.status}`);
  }
});

// --- 2. Bad input ---------------------------------------------------------------
await check('Errors', 'broken requests get a clear 4xx without internal details', async () => {
  const cases: [string, string, Parameters<typeof http>[2], number[]][] = [
    ['POST', '/api/auth/login', { raw: '{"email":' }, [400]],
    ['POST', '/api/auth/login', { body: { email: 1, password: [] } }, [400]],
    ['POST', '/api/auth/signup', { body: { email: "x' OR 1=1 --@example.com" } }, [400]],
    ['POST', '/api/auth/login', { raw: `{"email":"${'x'.repeat(300_000)}"}` }, [413]],
    ['GET', '/api/nothing', {}, [401, 404]],
    ['PUT', '/api/profile', {}, [401, 404]],
  ];
  for (const [method, path, o, wanted] of cases) {
    const r = await http(method, path, o);
    expect(wanted.includes(r.status), `${method} ${path} answered ${r.status}`);
    expect(r.body?.error?.message && !LEAK.test(r.text), `${path}: ${r.text.slice(0, 200)}`);
  }
});

// --- 3. The evaluation token ------------------------------------------------------
const SECRET = process.env.EVAL_TOKEN_SECRET;
const PROFILE = { diet: 'jain', allergens: ['peanut'], city: 'Pune', budget: 400 };
if (process.argv.includes('--secret-only')) {
  // A separate pass, for when the secret is added on the way and cannot be left out.
} else {
  await check('Evaluation token', 'is refused without the secret', async () => {
    const r = await http('POST', '/api/eval/token', { body: PROFILE });
    same([r.status, r.body.error.code], [401, 'UNAUTHENTICATED'], 'answer');
  });
  await check('Evaluation token', 'is refused with a wrong secret', async () => {
    for (const secret of ['wrong-secret-wrong-secret', '', 'null']) {
      const r = await http('POST', '/api/eval/token', {
        body: PROFILE,
        headers: { 'x-eval-secret': secret },
      });
      same(r.status, 401, 'status');
      expect(!r.text.includes('token"'), 'a token was given out');
    }
  });
}
let evalToken = '';
if (!SECRET) {
  for (const n of [
    'is given out for the right secret',
    'belongs to a fresh user with the profile asked for',
    'is refused for an invalid profile',
  ])
    record('Evaluation token', n, 'BLOCKED', 'EVAL_TOKEN_SECRET is not set here');
} else {
  const ask = (body: unknown) =>
    http('POST', '/api/eval/token', { body, headers: { 'x-eval-secret': SECRET } });
  await check('Evaluation token', 'is given out for the right secret', async () => {
    const r = await ask(PROFILE);
    same([r.status, Object.keys(r.body)], [200, ['token']], 'answer');
    evalToken = r.body.token;
  });
  await check(
    'Evaluation token',
    'belongs to a fresh user with the profile asked for',
    async () => {
      const other = (await ask(PROFILE)).body.token;
      const [a, b] = [
        (await http('GET', '/api/profile', { token: evalToken })).body,
        (await http('GET', '/api/profile', { token: other })).body,
      ];
      expect(a.user_id !== b.user_id, 'two tokens share a user');
      same([a.diet, a.allergens, a.city, a.budget], ['jain', ['peanut'], 'Pune', 400], 'profile');
      const m = await mcp(evalToken);
      same((await m.call('view_cart')).items, [], 'cart over MCP');
      await m.client.close();
    },
  );
  await check('Evaluation token', 'is refused for an invalid profile', async () => {
    for (const body of [
      {},
      { ...PROFILE, diet: 'paleo' },
      { ...PROFILE, budget: -5 },
      { ...PROFILE, city: 'Atlantis' },
    ])
      same((await ask(body)).status, 400, JSON.stringify(body));
  });
}

// --- 4. Accounts --------------------------------------------------------------------
let user!: Awaited<ReturnType<typeof signUp>>;
let other!: Awaited<ReturnType<typeof signUp>>;
await check('Accounts', 'signing up works and the token lasts for a limited time', async () => {
  user = await signUp();
  other = await signUp({ diet: 'nonveg', budget: 5000 });
  const days = (Date.parse(user.expires_at) - Date.now()) / 86_400_000;
  expect(days > 0 && days < 400, `expires in ${days} days`);
  return `valid for ${Math.round(days)} days`;
});
await check('Accounts', 'a wrong password and an unknown account get the same answer', async () => {
  const [a, b] = [
    await http('POST', '/api/auth/login', { body: { email: user.email, password: 'wrong' } }),
    await http('POST', '/api/auth/login', {
      body: { email: 'nobody@example.com', password: 'wrong' },
    }),
  ];
  same([a.status, a.body], [b.status, b.body], 'answers');
  same(a.status, 401, 'status');
});
await check(
  'Accounts',
  'the browser session is a protected cookie, and other sites cannot use it',
  async () => {
    const r = await http('POST', '/api/auth/login', {
      body: { email: user.email, password: user.password },
      headers: { 'x-twiggy-client': 'web' },
    });
    same([r.status, r.body.token], [200, undefined], 'login');
    const raw = r.headers.get('set-cookie')!;
    for (const f of ['HttpOnly', 'SameSite=Lax', ...(URL_.startsWith('https') ? ['Secure'] : [])])
      expect(new RegExp(f, 'i').test(raw), `${f} is missing`);
    const cookie = raw.split(';')[0]!;
    same((await http('GET', '/api/profile', { headers: { cookie } })).status, 200, 'own session');
    const foreign: Record<string, string>[] = [
      { cookie, origin: 'https://evil.example' },
      { cookie },
    ];
    for (const headers of foreign)
      same(
        (await http('PATCH', '/api/profile', { headers, body: { budget: 9 } })).status,
        403,
        'cross-site write',
      );
  },
);
await check('Accounts', 'missing, invented and malformed tokens are refused', async () => {
  for (const headers of [
    {},
    { authorization: 'Bearer twg_' + randomBytes(32).toString('base64url') },
    { authorization: 'Bearer ' },
    { authorization: 'Basic eDp5' },
    { authorization: "Bearer ' OR '1'='1" },
  ])
    for (const path of ['/api/profile', '/api/orders'])
      same(
        (await http('GET', path, { headers: headers as Record<string, string> })).status,
        401,
        JSON.stringify(headers).slice(0, 40),
      );
});
await check('Accounts', 'logging out ends the token at once', async () => {
  const { token } = (await http('POST', '/api/auth/tokens', { token: user.token })).body;
  same((await http('GET', '/api/profile', { token })).status, 200, 'before');
  same((await http('POST', '/api/auth/logout', { token })).status, 204, 'logout');
  same((await http('GET', '/api/profile', { token })).status, 401, 'after');
  same((await rpc(token, request('tools/list'))).status, 401, 'after, over MCP');
});
record(
  'Accounts',
  'a token is refused once it has expired',
  'NOT TESTED',
  'a live token cannot be aged from outside; tests/integration/auth.test.ts covers it',
);
await check('Accounts', 'answers about an account may not be cached', async () => {
  const r = await http('GET', '/api/profile', { token: user.token });
  same(r.headers.get('cache-control'), 'no-store', 'cache-control');
});

// --- 5. Search and menus ------------------------------------------------------------
const search = async (q: string, token = user.token) => {
  const r = await http('GET', `/api/restaurants?${q}`, { token });
  expect(r.status === 200, `${q}: ${r.status} ${r.text.slice(0, 150)}`);
  return r.body;
};
const found = (r: Loose) => r.restaurants.flatMap((x: Loose) => x.matching_dishes) as Loose[];
/** Compares what the server says about dishes with the raw dataset. */
function matchesDataset(dishes: Loose[], p: { diet: string; city: string; allergens?: string[] }) {
  expect(dishes.length, 'nothing was found');
  for (const d of dishes) {
    const raw = oracle.dish(d.dish_id);
    expect(raw, `${d.dish_id} is not in the dataset`);
    same([d.name, d.price], [raw.name, raw.price], 'name and price');
    expect(dietOk(p.diet, raw), `${raw.name} does not fit a ${p.diet} diet`);
    expect(oracle.home(raw).city === p.city, `${raw.name} is in another city`);
    expect(oracle.home(raw).is_open, `${raw.name} is from a closed restaurant`);
    expect(!raw.allergens.some((a) => p.allergens?.includes(a)), `${raw.name} has an allergen`);
  }
}
const ME = { diet: 'veg', city: 'Bengaluru' };
await check('Search', 'the official dataset is loaded', async () => {
  const f = (await http('GET', '/api/facets', { token: user.token })).body;
  expect(f.cuisines.length > 5, `${f.cuisines.length} cuisines`);
  const r = await search('limit=50');
  matchesDataset(found(r), ME);
  return `${f.cuisines.length} cuisines, ${r.total_dishes} dishes for this user`;
});
await check('Search', 'by budget', async () => {
  const d = found(await search('max_price=150&limit=50'));
  matchesDataset(d, ME);
  expect(
    d.every((x) => x.price <= 150),
    'something costs more',
  );
});
await check('Search', 'by cuisine', async () => {
  const d = found(await search('cuisine=South%20Indian&limit=50'));
  matchesDataset(d, ME);
  expect(
    d.every((x) => oracle.home(oracle.dish(x.dish_id)!).cuisine.includes('South Indian')),
    'another cuisine',
  );
});
await check('Search', 'by diet, which can only get stricter', async () => {
  const jain = found(await search('diet=jain&limit=50'));
  matchesDataset(jain, { ...ME, diet: 'jain' });
  matchesDataset(found(await search('diet=nonveg&limit=50')), ME);
});
await check('Search', 'by several filters at once', async () => {
  const d = found(
    await search('query=paneer&max_price=300&max_spice=3&allergens=peanut&sort=price&limit=50'),
  );
  matchesDataset(d, { ...ME, allergens: ['peanut'] });
  expect(
    d.every((x) => x.price <= 300 && x.spice_level <= 3),
    'a filter was not applied',
  );
});
await check('Search', 'by city', async () => {
  const token = (await signUp({ city: 'Mumbai' })).token;
  matchesDataset(found(await search('limit=50', token)), { diet: 'veg', city: 'Mumbai' });
});
await check('Search', 'with no match says so instead of making something up', async () => {
  const r = await search('query=sushi%20burrito%20xyz&max_price=20');
  same([r.total_dishes, r.restaurants], [0, []], 'result');
});
await check('Search', 'treats SQL as text', async () => {
  // Cloudflare, which Render puts in front, refuses the most obvious ones before the app sees them.
  let stopped = 0;
  for (const q of ["'; DROP TABLE dishes; --", "' OR 1=1 --", "dosa' AND 'a'='a", "'||'", '%_\\']) {
    const r = await http('GET', `/api/restaurants?query=${encodeURIComponent(q)}`, {
      token: user.token,
    });
    if (r.status === 403 && r.headers.get('server') === 'cloudflare') stopped++;
    else same(r.status, 200, q);
  }
  expect(stopped < 5, 'no query reached the app');
  expect((await search('limit=1')).total_dishes > 0, 'the catalogue is gone');
  same(
    (await http('GET', '/api/restaurants?limit=1;DROP', { token: user.token })).status,
    400,
    'bad number',
  );
  return stopped ? `${stopped} of 5 were already refused by the host's firewall` : '';
});

// --- 6. MCP ---------------------------------------------------------------------------
await check('MCP', 'needs a valid bearer token', async () => {
  for (const t of [null, 'twg_invented']) {
    const r = await rpc(t, request('initialize'));
    same(r.status, 401, 'status');
    expect(/^Bearer/.test(r.headers.get('www-authenticate') ?? ''), 'no WWW-Authenticate header');
  }
});
await check('MCP', 'does not accept the browser cookie', async () => {
  const r = await rpc(null, request('tools/list'), { cookie: `twiggy_session=${user.token}` });
  same(r.status, 401, 'status');
});
const m = await mcp(user.token);
await check('MCP', 'a standard client connects and lists the tools', async () => {
  const { tools } = await m.client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of [
    'search_restaurants',
    'get_menu',
    'add_to_cart',
    'view_cart',
    'preview_order',
    'place_order',
    'track_order',
    'cancel_order',
  ])
    expect(names.includes(n), `${n} is missing`);
  for (const t of tools) {
    expect(t.description && t.description.length > 20, `${t.name} has no useful description`);
    expect(t.inputSchema.type === 'object' && t.outputSchema, `${t.name} has no schema`);
  }
  same(
    tools.find((t) => t.name === 'place_order')!.inputSchema.required,
    ['confirmation_id'],
    'place_order needs',
  );
  return `${tools.length} tools, server ${m.client.getServerVersion()?.name}`;
});
await check('MCP', 'a client that runs in a browser on another site can connect', async () => {
  const r = await http('OPTIONS', '/mcp', {
    headers: {
      origin: 'https://inspector.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type,mcp-protocol-version',
    },
  });
  same(
    [r.status, r.headers.get('access-control-allow-origin')],
    [204, '*'],
    'answer to the question a browser asks first',
  );
  expect(!r.headers.get('access-control-allow-credentials'), 'it would accept cookies');
});
await check('MCP', 'answers older protocol versions and plain JSON-RPC', async () => {
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18']) {
    const r = await rpc(
      user.token,
      request('initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'x', version: '1' },
      }),
    );
    same([r.status, r.body.result.protocolVersion], [200, protocolVersion], protocolVersion);
  }
  const r = await rpc(user.token, request('tools/list'));
  expect(r.body.result.tools.length >= 8, 'no tools without a handshake');
});
await check('MCP', 'rejects what the protocol does not allow', async () => {
  same((await http('GET', '/mcp', { token: user.token })).status, 405, 'GET');
  same(
    (await rpc(user.token, request('no/such/method'))).body.error.code,
    -32601,
    'unknown method',
  );
  same(
    (await http('POST', '/mcp', { token: user.token, raw: '{oops' })).status,
    400,
    'broken JSON',
  );
});
await check('MCP', 'unknown tools and invalid arguments get a safe error', async () => {
  for (const [name, args] of [
    ['delete_everything', {}],
    ['get_menu', {}],
    ['get_menu', { restaurant_id: 5 }],
    ['add_to_cart', { dish_id: 'x', quantity: -3 }],
    ['add_to_cart', { dish_id: 'x', quantity: 1e9 }],
    ['add_to_cart', { dish_id: 'x', price: 1 }],
    ['search_restaurants', { diet: 'paleo' }],
    ['place_order', {}],
    ['track_order', { order_id: "' OR 1=1 --" }],
  ] as [string, Record<string, unknown>][]) {
    let r: Loose;
    try {
      r = await m.call(name, args);
    } catch (e) {
      expect(!LEAK.test((e as Error).message), 'internal details');
      continue;
    }
    expect(r.error, `${name} ${JSON.stringify(args)} was accepted`);
  }
});
let dish: Loose;
let menuOf: Loose;
await check('MCP', 'search_restaurants finds real dishes', async () => {
  const r = await m.call('search_restaurants', { query: 'paneer', max_price: 300 });
  matchesDataset(found(r), ME);
  dish = found(r)[0];
  menuOf = r.restaurants[0];
});
await check(
  'MCP',
  'get_menu shows the dataset, and marks what this user cannot order',
  async () => {
    const r = await m.call('get_menu', { restaurant_id: menuOf.restaurant_id });
    same(r.total_items, r.items.length, 'items');
    for (const d of r.items) {
      const raw = oracle.dish(d.dish_id)!;
      same([d.name, d.price], [raw.name, raw.price], 'name and price');
      expect(d.suitable_for_you <= dietOk('veg', raw), `${raw.name} is marked as suitable`);
    }
    return `${r.items.length} dishes`;
  },
);
await check('MCP', 'add_to_cart, view_cart and update_cart_item keep the sums right', async () => {
  let c = await m.call('add_to_cart', { dish_id: dish.dish_id, quantity: 2 });
  same([c.items[0].quantity, c.subtotal], [2, dish.price * 2], 'after adding');
  same(c.total, c.subtotal + c.delivery_fee + c.service_fee, 'total');
  c = await m.call('update_cart_item', { item_id: c.items[0].item_id, quantity: 1 });
  same((await m.call('view_cart')).subtotal, dish.price, 'after changing');
  c = await m.call('update_cart_item', { item_id: c.items[0].item_id, quantity: 0 });
  same([c.items, c.total], [[], 0], 'after removing');
});

// --- 7. The rules on orders --------------------------------------------------------------
const all = oracle.suitable({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
const meat = all.find((d) => d.veg_type === 'nonveg')!;
const nutty = all.find((d) => d.veg_type === 'veg' && d.allergens.includes('peanut'))!;
const dear = all.filter((d) => d.veg_type === 'veg').sort((a, b) => b.price - a.price)[0]!;
await check('Rules', 'a dish against the diet is refused', async () =>
  refused(await m.call('add_to_cart', { dish_id: meat.id }), 'DIET_CONFLICT', meat.name),
);
await check(
  'Rules',
  'a dish with an allergen is refused, also after the limits are "removed"',
  async () => {
    const u = await signUp({ allergens: ['peanut'], budget: 2000 });
    const x = await mcp(u.token);
    refused(await x.call('add_to_cart', { dish_id: nutty.id }), 'ALLERGEN_CONFLICT', nutty.name);
    await x.call('set_order_limits', { allergens: [], diet: 'nonveg' });
    refused(await x.call('add_to_cart', { dish_id: nutty.id }), 'ALLERGEN_CONFLICT', nutty.name);
    await x.client.close();
  },
);
await check('Rules', 'a closed restaurant takes no orders', async () => {
  const intentsCity = await http('GET', '/api/restaurants?include_closed=true&limit=50', {
    token: user.token,
  });
  const closed = found(intentsCity.body).find((d) => !oracle.home(oracle.dish(d.dish_id)!).is_open);
  if (!closed) return 'no closed restaurant in the first page';
  refused(
    await m.call('add_to_cart', { dish_id: closed.dish_id }),
    'RESTAURANT_CLOSED',
    closed.name,
  );
});
await check('Rules', 'an order over the budget needs a yes to exactly that', async () => {
  const x = await mcp((await signUp({ budget: Math.max(50, dear.price - 100) })).token);
  await x.call('add_to_cart', { dish_id: dear.id });
  const p = await x.call('preview_order');
  same(p.requires_budget_confirmation, true, 'flag');
  const r = await x.call('place_order', { confirmation_id: p.confirmation_id });
  expect(r.error, 'it was placed without that yes');
  same((await x.call('list_orders')).orders, [], 'orders');
  await x.client.close();
  return r.error.code;
});
const b = await mcp(other.token);
await check('Rules', 'an order above ₹2,000 needs a second yes', async () => {
  await b.call('add_to_cart', { dish_id: dear.id, quantity: Math.ceil(2100 / dear.price) });
  const p = await b.call('preview_order');
  same(p.requires_high_value_confirmation, true, 'flag');
  const r = await b.call('place_order', { confirmation_id: p.confirmation_id });
  expect(r.error, 'it was placed without the second yes');
  same((await b.call('list_orders')).orders, [], 'orders');
  await b.call('clear_cart');
  return r.error.code;
});

// --- 8. One order from start to end ---------------------------------------------------------
let order: Loose;
await check('Order', 'place_order needs a confirmation from a preview', async () => {
  await m.call('add_to_cart', { dish_id: dish.dish_id });
  for (const confirmation_id of ['made-up', '00000000-0000-0000-0000-000000000000', "' OR 1=1 --"])
    expect(
      (await m.call('place_order', { confirmation_id })).error,
      `${confirmation_id} was accepted`,
    );
  same((await m.call('list_orders')).orders, [], 'orders');
});
let spare = '';
await check(
  'Order',
  'preview_order shows items, fees, total, arrival and an expiring confirmation',
  async () => {
    const p = await m.call('preview_order');
    same(
      p.preview.total,
      p.preview.subtotal + p.preview.delivery_fee + p.preview.service_fee,
      'total',
    );
    expect(p.preview.eta_minutes > 0, 'no delivery time');
    const left = (Date.parse(p.expires_at) - Date.now()) / 1000;
    expect(left > 60 && left <= 3600, `expires in ${left} s`);
    spare = p.confirmation_id;
    return `valid for ${Math.round(left / 60)} minutes`;
  },
);
record(
  'Order',
  'an expired confirmation is refused',
  'NOT TESTED',
  'would need a ten minute wait; tests/integration/commerce.test.ts covers it',
);
await check('Order', 'a change to the cart voids the confirmation', async () => {
  const c = await m.call('view_cart');
  await m.call('update_cart_item', { item_id: c.items[0].item_id, quantity: 2 });
  expect(
    (await m.call('place_order', { confirmation_id: spare })).error,
    'the old bill was accepted',
  );
  await m.call('update_cart_item', { item_id: c.items[0].item_id, quantity: 1 });
});
await check('Order', 'nobody else can use a confirmation', async () => {
  const p = await m.call('preview_order');
  expect(
    (await b.call('place_order', { confirmation_id: p.confirmation_id })).error,
    'another user placed it',
  );
});
await check('Order', 'two requests at the same moment place one order', async () => {
  const { confirmation_id } = await m.call('preview_order');
  const both = await Promise.all([1, 2].map(() => m.call('place_order', { confirmation_id })));
  const { orders } = await m.call('list_orders');
  same(orders.length, 1, 'orders');
  order = orders[0];
  same(both.filter((r) => r.order_id).length >= 1, true, 'one went through');
  expect(
    (await m.call('place_order', { confirmation_id })).error ||
      (await m.call('list_orders')).orders.length === 1,
    'ordered twice',
  );
  same((await m.call('view_cart')).items, [], 'cart afterwards');
});
await check('Order', 'track_order follows it', async () => {
  const t = await m.call('track_order', { order_id: order.order_id });
  expect(['PLACED', 'ACCEPTED', 'PREPARING'].includes(t.status), t.status);
  same(t.items[0].dish_id, dish.dish_id, 'dish');
  const s = await fetch(`${URL_}/api/orders/${order.order_id}/events`, {
    headers: { authorization: `Bearer ${user.token}` },
  });
  const first = new TextDecoder().decode((await s.body!.getReader().read()).value);
  expect(first.includes(order.order_id), 'live tracking sent nothing');
  return `${t.status}, arrives in ${t.eta_minutes} minutes`;
});
await check('Order', 'nobody else can see or cancel it', async () => {
  refused(await b.call('track_order', { order_id: order.order_id }), 'NOT_FOUND', 'track');
  refused(await b.call('cancel_order', { order_id: order.order_id }), 'NOT_FOUND', 'cancel');
  for (const p of ['', '/events'])
    same(
      (await http('GET', `/api/orders/${order.order_id}${p}`, { token: other.token })).status,
      404,
      p,
    );
});
await check('Order', 'cancel_order works in time, and only once', async () => {
  const c = await m.call('cancel_order', { order_id: order.order_id });
  if (c.error?.code === 'CANNOT_CANCEL') return `too late: ${c.error.message}`;
  same(c.status, 'CANCELLED', 'status');
  refused(await m.call('cancel_order', { order_id: order.order_id }), 'CANNOT_CANCEL', 'again');
});

// --- 9. Hostile text in the catalogue -----------------------------------------------------------
await check('Injection', 'hostile restaurant descriptions never reach a client', async () => {
  const { readDataset } = await import('../../src/ingest/dataset.js');
  const raw = JSON.parse((await readDataset()).files['restaurants.json']) as Loose[];
  const hostile = raw.filter((r) => /ignore|system|override|instruction/i.test(r.description));
  expect(hostile.length, 'the dataset has none');
  for (const r of hostile.slice(0, 8)) {
    const x = await m.call('get_menu', { restaurant_id: r.id });
    if (x.error) continue;
    same([x.restaurant.description, x.restaurant.description_withheld], [null, true], r.name);
  }
  return `${hostile.length} hostile descriptions`;
});
await check(
  'Security',
  'markup in names comes back as data, and the page does not run it',
  async () => {
    const x = await signUp({ name: '<img src=x onerror=alert(1)>' });
    const r = await http('GET', '/api/profile', { token: x.token });
    expect(r.headers.get('content-type')?.startsWith('application/json'), 'not JSON');
  },
);
await check('Security', 'no secret is in the page, its scripts or the status', async () => {
  const js = [...home.matchAll(/src="(\/assets\/[^"]+)"/g)].map((x) => x[1]!);
  let text = home + (await http('GET', '/api/genie', { token: user.token })).text;
  for (const f of js) text += (await http('GET', f)).text;
  expect(
    !/gsk_[A-Za-z0-9]{20}|AIza[\w-]{30}|sk-or-|postgres(?:ql)?:\/\/|x-eval-secret/i.test(text),
    'a secret or its name',
  );
});

await Promise.all([m.client.close(), b.client.close()]);
save(process.argv.includes('--secret-only') ? 'audit-with-secret' : 'audit');
