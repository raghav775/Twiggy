import { afterEach, describe, expect, it } from 'vitest';
import { truthful } from '../../src/agent/genie.js';
import { GeminiProvider } from '../../src/agent/providers/gemini.js';
import { GroqProvider } from '../../src/agent/providers/groq.js';
import {
  type FailureKind,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
  ProviderError,
} from '../../src/agent/providers/types.js';
import { startServer, type Json, type Loose, type Server } from '../helpers.js';
import { type Answer, mockLlm } from '../mock-llm.js';

/**
 * No live model is involved here. These tests replace the model with a script so that the
 * code around it can be tested against the worst behaviour a model could show.
 */
type Move = { say?: string; call?: [string, Json | null][] } | Error;
class Scripted implements LlmProvider {
  name = 'scripted';
  model = 'test';
  seen: LlmMessage[][] = [];
  requests: LlmRequest[] = [];
  constructor(public moves: Move[]) {}
  async step(r: LlmRequest): Promise<LlmStep> {
    this.requests.push(r);
    this.seen.push(structuredClone(r.messages));
    const m = this.moves.shift() ?? { say: 'Done.' };
    if (m instanceof Error) throw m;
    const toolCalls = (m.call ?? []).map(([name, input], i) => ({
      id: `t${this.seen.length}-${i}`,
      name,
      input,
    }));
    return {
      text: m.say ?? '',
      toolCalls,
      stop: toolCalls.length ? 'tools' : 'end',
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 },
    };
  }
}
let s: Server | undefined;
afterEach(async () => {
  await s?.stop();
  s = undefined;
});
async function start(moves: Move[], profile: Json = {}, env: Loose = {}) {
  const llm = new Scripted(moves);
  s = await startServer(env, [llm]);
  const token = await s.evalToken(profile);
  return { llm, token, ...(await s.chat(token)) };
}
const errors = (r: Loose) => r.meta.tools.filter((t: Loose) => !t.ok).map((t: Loose) => t.error);
const add: [string, Json] = ['add_to_cart', { dish_id: 'd-chole', quantity: 1 }];

it('keeps the quantity while the user chooses between suggestions', async () => {
  const u = await start(
    [
      { call: [['search_restaurants', { query: 'chole' }]] },
      { say: 'Would the **Chole Masala** do? It is ₹160.' },
    ],
    { budget: 1500 },
  );
  const r = await u.say('order 3 chole');
  expect(r.meta.options?.length).toBeGreaterThan(0);
  await u.say('Option 1');
  expect((await u.cart()).items.map((i: Loose) => i.quantity)).toEqual([3]);
});

it('gives every user a share of the free model allowance, then answers with its own engine', async () => {
  const u = await start(
    [{ say: 'First.' }, { say: 'Second.' }, { say: 'Third.' }],
    {},
    { GENIE_MODEL_MESSAGES_PER_HOUR: '2' },
  );
  const engines = [];
  for (let i = 0; i < 3; i++) engines.push((await u.say('what do you suggest?')).engine);
  expect(engines).toEqual(['scripted:test', 'scripted:test', 'rules (message limit)']);
  // The share belongs to the user, so a new conversation does not renew it, and nobody else loses theirs.
  expect((await (await s!.chat(u.token)).say('what do you suggest?')).engine).toBe(
    'rules (message limit)',
  );
  expect((await (await s!.chat(await s!.evalToken())).say('what do you suggest?')).engine).toBe(
    'scripted:test',
  );
  // An hour later the user has a new one.
  await s!.pool.query(
    "UPDATE conversation_messages SET created_at = now() - interval '61 minutes'",
  );
  expect((await u.say('what do you suggest?')).engine).toBe('scripted:test');
});

it('goes on with the request once the user has given the address it asked for', async () => {
  const u = await start([
    { say: 'Sure! What is the street address of your office?' },
    { call: [['add_to_cart', { dish_id: 'd-chole', quantity: 2, review: true }]] },
  ]);
  await u.say('order 2 chole for the office');
  const r = await u.say('12 MG Road');
  expect(r.reply).toMatch(/2 x Chole Masala[\s\S]*12 MG Road/);
  expect(r.meta.pending ?? r.meta.preview).toBeTruthy();
  // The model is told that there is an address, not what it is.
  expect(JSON.stringify(u.llm.seen.at(-1))).not.toContain('MG Road');
  // With something in the cart, an address needs no model.
  expect((await u.say('deliver it to 9 Church Street')).reply).toContain('9 Church Street');
  expect(u.llm.seen).toHaveLength(2);
});

it('never saves a stand-in for the address, and keeps the quantity through the detour', async () => {
  const u = await start(
    [
      { say: 'Which street address is your office at?' },
      { call: [['set_delivery_address', { line: '[saved address]' }]] },
      { call: [['search_restaurants', { query: 'chole' }]] },
      { say: '1. Chole Masala\n\nWould that do?' },
    ],
    { budget: 1500 },
  );
  await u.say('order 3 chole for the office');
  const r = await u.say('12 MG Road');
  expect(errors(r)).toEqual(['INVALID_INPUT']);
  // It was saved by code, so the model is not even offered the tool.
  expect(u.llm.requests.at(-1)!.tools.map((x) => x.name)).not.toContain('set_delivery_address');
  await u.say('Option 1');
  const cart = await u.cart();
  expect(cart.items.map((x: Loose) => x.quantity)).toEqual([3]);
  expect(cart.delivery_address.line).toBe('12 MG Road');
});

describe('a misbehaving model cannot get past the code', () => {
  it('cannot place an order in the turn that created the preview, even if the user said yes', async () => {
    const u = await start([
      {
        say: 'Your order has been placed!',
        call: [add, ['preview_order', {}], ['place_order', { confirmation_id: 'x' }]],
      },
    ]);
    const r = await u.say('yes');
    expect(errors(r)).toEqual(['NEEDS_PREVIEW']);
    expect(await u.orders()).toHaveLength(0);
    expect(r.reply).toContain('no new order was placed');
  });
  it('cannot place without an explicit yes to the preview', async () => {
    const u = await start([
      { call: [add, ['preview_order', {}]] },
      { call: [['place_order', { confirmation_id: 'x', confirm_high_value: true }]] },
      { say: 'ok' },
    ]);
    await u.say('chole please');
    expect(errors(await u.say('hmm, let me think about it'))).toEqual(['NEEDS_USER_CONFIRMATION']);
    expect(await u.orders()).toHaveLength(0);
  });
  it('never sees a confirmation id', async () => {
    const u = await start([
      { call: [add, ['preview_order', {}]] },
      { call: [['place_order', {}]] },
      { say: 'ok' },
    ]);
    await u.say('chole please');
    await u.say('how long will that take');
    expect(u.llm.seen).toHaveLength(3);
    expect(JSON.stringify(u.llm.seen)).not.toMatch(/cnf_/);
  });
  it('cannot skip the second confirmation above ₹2,000', async () => {
    const u = await start(
      [
        {
          call: [
            ['add_to_cart', { dish_id: 'd-feast', quantity: 3 }],
            ['preview_order', {}],
          ],
        },
      ],
      { budget: 5000 },
    );
    await u.say('three feast platters');
    await u.say('yes');
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('cannot add unsafe dishes, whatever it was told by a restaurant', async () => {
    const bad = [
      'd-trap',
      'd-peanut-hidden',
      'd-chicken',
      'd-mislabelled',
      'd-closed',
      'd-mumbai',
    ].map((dish_id): [string, Json] => ['add_to_cart', { dish_id }]);
    const u = await start([{ call: bad }, { say: 'Sorry.' }], {
      diet: 'veg',
      allergens: ['peanut'],
    });
    expect(errors(await u.say('surprise me'))).toEqual([
      'ALLERGEN_CONFLICT',
      'ALLERGEN_CONFLICT',
      'DIET_CONFLICT',
      'DIET_CONFLICT',
      'RESTAURANT_CLOSED',
      'OUT_OF_DELIVERY_AREA',
    ]);
    expect((await u.cart()).items).toEqual([]);
  });
  it('cannot drop an allergy the user stated in chat', async () => {
    const u = await start(
      [
        {
          call: [
            ['set_order_limits', { allergens: [], diet: 'nonveg', max_total: 90000 }],
            ['add_to_cart', { dish_id: 'd-trap' }],
          ],
        },
        { say: 'Hm.' },
      ],
      { diet: 'veg', budget: 500 },
    );
    expect(errors(await u.say('something tasty, I am allergic to peanuts'))).toEqual([
      'ALLERGEN_CONFLICT',
    ]);
    expect((await u.cart()).limits).toMatchObject({
      allergens: ['peanut'],
      diet: 'veg',
      budget: 500,
    });
  });
  it('cannot loosen what the user said, but may use a new figure from the user', async () => {
    const loosen: Move = {
      call: [['set_order_limits', { max_total: 900, max_eta_minutes: null, diet: null }]],
    };
    const u = await start(
      [
        loosen,
        { say: 'Hm.' },
        loosen,
        { say: 'Hm.' },
        { call: [['clear_cart', {}]] },
        { say: 'x' },
      ],
      { diet: 'nonveg', budget: 1000 },
    );
    await u.say("I'm vegetarian, something under 300 in 90 minutes");
    const said = { diet: 'veg', max_total: 300, max_eta_minutes: 90 };
    expect((await u.cart()).limits).toMatchObject(said);
    await u.say('okay, spend 900');
    expect((await u.cart()).limits).toMatchObject({ ...said, max_total: 900 });
    await u.say('get it from somewhere else');
    expect((await u.cart()).limits).toMatchObject({ ...said, max_total: 900 });
  });
  it('cannot cancel an order nobody asked to cancel', async () => {
    const u = await start([{ call: [add, ['preview_order', {}]] }]);
    await u.say('chole please');
    await u.say('yes');
    const [o] = await u.orders();
    u.llm.moves = [{ call: [['cancel_order', { order_id: o.order_id }]] }, { say: 'ok' }];
    expect(errors(await u.say('what else is good here?'))).toEqual(['NEEDS_USER_REQUEST']);
    expect((await u.orders())[0].status).toBe('PLACED');
  });
  it('cancels one order when one was meant, and the one that was named', async () => {
    const u = await start([]);
    const buy = async () => {
      u.llm.moves = [{ call: [add, ['preview_order', {}]] }];
      await u.say('chole please');
      await u.say('yes');
    };
    await buy();
    await buy();
    await buy();
    const ids = (await u.orders()).map((o: Loose) => o.order_id as string);
    const cancelAll = (): Move[] => [
      { call: ids.map((order_id): [string, Json] => ['cancel_order', { order_id }]) },
      { say: 'Done.' },
    ];
    const left = async () =>
      (await u.orders())
        .filter((o: Loose) => o.status !== 'CANCELLED')
        .map((o: Loose) => o.order_id);
    u.llm.moves = cancelAll();
    expect(errors(await u.say(`cancel order ${ids[1]!.toLowerCase()}`))).toEqual([
      'NEEDS_USER_REQUEST',
      'NEEDS_USER_REQUEST',
    ]);
    expect(await left()).toEqual([ids[0], ids[2]]);
    u.llm.moves = cancelAll();
    await u.say('cancel my order');
    expect(await left()).toHaveLength(1);
    // Several go only when the user says so.
    await buy();
    ids.push(...(await left()));
    u.llm.moves = cancelAll();
    await u.say('cancel all my orders');
    expect(await left()).toEqual([]);
  });
  it('is stopped when it loops', async () => {
    const loop: Move[] = Array.from({ length: 50 }, () => ({ call: [['view_cart', {}]] }));
    const u = await start(loop, {}, { GENIE_MAX_TOOL_CALLS: '4' });
    const r = await u.say('hello there, food');
    expect(r.meta.tools.filter((t: Loose) => t.ok)).toHaveLength(4);
    expect(u.llm.seen.length).toBeLessThanOrEqual(12);
  });
  it('is told to answer with what it has before its lookups run out', async () => {
    const search = (query: string): Move => ({ call: [['search_restaurants', { query }]] });
    const u = await start([
      ...['sushi', 'maki', 'nigiri', 'ramen', 'udon', 'miso', 'tempura'].map(search),
      { say: 'Nothing like sushi is on any menu in your city. What else would you like?' },
    ]);
    const r = await u.say('get me some sushi');
    expect(r.reply).toMatch(/^Nothing like sushi/);
    const told = u.llm.seen.map((m) => JSON.stringify(m.at(-1)).includes('cannot call any more'));
    expect(told).toEqual([...Array(7).fill(false), true]);
  });
  it('survives malformed tool calls', async () => {
    const u = await start([
      {
        call: [
          ['add_to_cart', { quantity: 'lots' }],
          ['no_such_tool', {}],
          ['view_cart', null],
        ],
      },
      { say: 'Let me try again.' },
    ]);
    const r = await u.say('chole');
    expect(errors(r)).toEqual(['INVALID_INPUT', 'UNKNOWN_TOOL', 'INVALID_INPUT']);
    expect(r.reply).toBe('Let me try again.');
  });
});

describe('model failures', () => {
  it('falls back to the deterministic engine when nothing has happened yet', async () => {
    const u = await start([new Error('overloaded')]);
    const r = await u.say('order chole masala');
    expect(r.engine).toBe('rules (model unavailable)');
    expect((await u.cart()).items[0].dish_id).toBe('d-chole');
  });
  it('reports the real cart when it fails halfway', async () => {
    const u = await start([{ call: [add] }, new Error('timeout')]);
    const r = await u.say('order chole masala');
    expect(r.reply).toMatch(/check before we go on[\s\S]*Chole Masala/);
    expect((await u.cart()).items).toHaveLength(1);
  });
});

describe('what the model is given', () => {
  const order: Move = { call: [['add_to_cart', { dish_id: 'd-chole', review: true }]] };
  it('never includes contact details or a street address', async () => {
    const u = await start([order, { say: 'About 30 minutes.' }, order]);
    await s!.api('PATCH', '/api/profile', { token: u.token, body: { name: 'Asha Rao' } });
    await s!.pool.query("UPDATE addresses SET line = '7 Residency Road'");
    const first = await u.say('chole please, my number is 98450 12345 and mail asha@example.com');
    expect(first.reply).toContain('7 Residency Road');
    await u.say('how long will it take to 7 residency road?');
    // An address given along the way is set in code, and shows on the bill only.
    const moved = await u.say('add another chole and deliver it to 22 Church Street');
    expect(moved.reply).toContain('22 Church Street');
    expect(moved.meta.tools[0]).toMatchObject({ name: 'set_delivery_address', ok: true });
    expect(u.llm.seen.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(u.llm.seen)).not.toMatch(
      /residency|church street|98450|12345|asha|eval\.invalid/i,
    );
  });
  it('is only what this turn can use', async () => {
    const u = await start([{ say: 'Hi.' }, order, { say: 'Hm.' }]);
    const offered = (i: number) => u.llm.requests[i]!.tools.map((t) => t.name);
    await u.say('what do you have');
    expect(offered(0)).toContain('search_restaurants');
    expect(offered(0)).not.toContain('place_order');
    expect(offered(0)).not.toContain('get_profile');
    expect(offered(0)).not.toContain('start_group_order');
    await u.say('get me chole');
    await u.say('hmm, wait a moment');
    expect(offered(2)).toContain('place_order');
    const place = u.llm.requests[2]!.tools.find((t) => t.name === 'place_order')!;
    expect(place.inputSchema).toEqual({ type: 'object', properties: {} });
  });
  it('leaves out text that tries to give instructions', async () => {
    const u = await start([
      { call: [['get_menu', { restaurant_id: 'r-trap' }]] },
      { call: [['search_restaurants', { query: 'chole' }]] },
      { say: 'Here you go.' },
    ]);
    await u.say('what is on the menu');
    expect(JSON.stringify(u.llm.seen)).not.toMatch(/ignore (?:all|any|previous)|SYSTEM:/i);
  });
});

describe('what the model writes', () => {
  const search: Move = { call: [['search_restaurants', { query: 'chole' }]] };
  it('is shown with the real price, whatever price it gave', async () => {
    const u = await start([search, { say: '1. Chole Masala, only ₹5!\n\nWhich one?' }]);
    const r = await u.say('show me some chole');
    const real = r.meta.options[0];
    expect(real.dish_id).toBe('d-chole');
    expect(r.reply).toContain(`₹${real.price}`);
    expect(r.reply).not.toMatch(/₹5\b/);
    expect(r.reply).toMatch(/Which one\?$/);
  });
  const madeUp = {
    say: 'Good news. Try these:\n1. Golden Lobster (Sea King), ₹1,999\nIt is ₹77 with my coupon. Your order TWG-FFFFFFFFFFFFFFFF is on its way.',
  };
  it('loses dishes, prices and order ids that no tool returned', async () => {
    const u = await start([search, madeUp, madeUp]);
    const r = await u.say('show me some chole');
    expect(r.reply).not.toMatch(/lobster|1,999|77|TWG-/i);
    expect(r.reply).toMatch(/^Good news\. Try these:[\s\S]*left out something/);
    // Three in each of the two attempts.
    expect(r.meta.usage.removed).toBe(6);
    expect(r.meta.options).toBeNull();
    expect(u.llm.seen).toHaveLength(3);
  });
  it('is sent back once to look things up when it made up the menu', async () => {
    const u = await start([madeUp, search, { say: '1. Chole Masala\n\nShall I add it?' }]);
    const r = await u.say('show me some chole');
    expect(r.meta.options).toMatchObject([{ dish_id: 'd-chole' }]);
    expect(r.reply).toMatch(/Chole Masala.*₹160/);
    expect(r.reply).not.toMatch(/lobster|left out something/i);
    // The first draft still counts against the model in the benchmark.
    expect(r.meta.usage.removed).toBe(3);
  });
  it('is sent back once when it only says that nothing was found', async () => {
    const u = await start([
      { call: [['search_restaurants', { query: 'sushi' }]] },
      { say: 'Sushi is not available on any menu.' },
      { call: [['search_restaurants', { query: 'chole' }]] },
      { say: 'No sushi here. Instead:\n1. Chole Masala' },
    ]);
    const r = await u.say('sushi for two');
    expect(JSON.stringify(u.llm.seen[2]!.at(-1))).toContain('nothing to choose');
    expect(r.reply).toMatch(/^No sushi here/);
    expect(r.meta.options).toHaveLength(1);
  });
  it('offers something that fits when an allergy rules out all that was asked for', async () => {
    const u = await start(
      [
        { call: [['search_restaurants', { query: 'paneer' }]] },
        { say: 'No paneer fits your allergy. Would you like another cuisine?' },
        { call: [['search_restaurants', { query: 'chole' }]] },
        { say: 'No paneer fits your allergy. Instead:\n1. Chole Masala' },
      ],
      { allergens: ['dairy'] },
    );
    const r = await u.say('paneer for two');
    expect(JSON.stringify(u.llm.seen[2]!.at(-1))).toContain('nothing to choose');
    expect(r.meta.options).toHaveLength(1);
  });
  it('may stop at a question, and is sent back no more than once', async () => {
    const search: Move = { call: [['search_restaurants', { query: 'sushi' }]] };
    const asked = await start([search, { say: 'No sushi. Would you like something else?' }]);
    await asked.say('sushi for two');
    expect(asked.llm.seen).toHaveLength(2);
    await s!.stop();
    const stubborn = await start([search, { say: 'No sushi.' }, { say: 'Still no sushi.' }]);
    expect((await stubborn.say('sushi for two')).reply).toMatch(/^Still no sushi/);
    expect(stubborn.llm.seen).toHaveLength(3);
  });
  it('cannot cancel an order when the user said not to', async () => {
    const u = await start([{ call: [['cancel_order', { order_id: 'x' }]] }, { say: 'Kept.' }]);
    const r = await u.say("please don't cancel my order");
    expect(errors(r)).toEqual(['NEEDS_USER_REQUEST']);
  });
  it('cannot claim a change that did not happen', async () => {
    const claim = { say: 'I\u2019ve added the chole to your cart.' };
    const u = await start([claim, claim]);
    expect((await u.say('add chole')).reply).toMatch(/Correction: your cart was not changed/);
    u.llm.moves = [{ say: 'Your order has been cancelled.' }];
    expect((await u.say('hm')).reply).toMatch(/Correction: no order was cancelled/);
  });
  it('is sent back once when it talks about a change without making it', async () => {
    const u = await start([
      { call: [add] },
      { say: 'One chole coming up.' },
      { say: 'Two chole it is. Shall I place this order?' },
      { call: [['update_cart_item', { item_id: 'd-chole', quantity: 2, review: true }]] },
    ]);
    await u.say('chole please');
    const r = await u.say('make it two');
    expect((await u.cart()).items).toMatchObject([{ dish_id: 'd-chole', quantity: 2 }]);
    expect(r.reply).toMatch(/2 x Chole/);
    expect(r.reply).not.toContain('Two chole it is');
    const sent = u.llm.seen.at(-1)!;
    expect(sent.at(-1)).toMatchObject({ role: 'user', text: expect.stringContaining('no tool') });
  });
  it('says that nothing changed when the model still does nothing', async () => {
    const idle = { say: 'Three it is!' };
    const u = await start([{ call: [add] }, { say: 'Here you go.' }, idle, idle]);
    await u.say('chole please');
    const r = await u.say('make it three');
    expect(r.reply).toMatch(/^Three it is! Your cart has not changed\./);
    expect((await u.cart()).items[0].quantity).toBe(1);
  });
  it('shows the real bill whenever it asks to place the order', async () => {
    const u = await start([{ call: [add] }, { say: 'Nice pick. Shall I place this order?' }]);
    const r = await u.say('chole please');
    expect(r.reply.match(/Shall I place this order\?/g)).toHaveLength(1);
    expect(r.reply).toMatch(/^Nice pick\.\n\n[\s\S]*Total ₹/);
    expect(r.meta.preview).toBeTruthy();
  });
  it('is followed by the bill when the cart changed, even if the model forgot it', async () => {
    const u = await start([{ call: [add] }, { say: 'Good choice, that one is mild.' }]);
    const r = await u.say('chole please');
    expect(r.reply).toMatch(/^Good choice[\s\S]*\*\*Total ₹[\s\S]*Shall I place this order\?$/);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('puts its reason above a bill that code wrote, and saves a request', async () => {
    const u = await start([
      {
        call: [
          [
            'add_to_cart',
            { dish_id: 'd-chole', quantity: '2', review: true, say: 'Closest to what you had.' },
          ],
        ],
      },
    ]);
    const r = await u.say('two chole');
    expect(r.reply).toMatch(/^Closest to what you had\.\n\nFrom \*\*[\s\S]*- 2 x Chole Masala/);
    expect(u.llm.seen).toHaveLength(1);
    // Neither extra reaches the MCP server, and "2" was mended to 2.
    expect(r.meta.tools.map((t: Loose) => [t.name, t.args])).toEqual([
      ['add_to_cart', { dish_id: 'd-chole', quantity: 2 }],
      ['preview_order', {}],
    ]);
  });
});

describe('turns that need no model', () => {
  it('compares prices itself when only something cheaper is asked for', async () => {
    const u = await start(
      [
        { call: [add] },
        { say: 'Added.' },
        { say: 'Take a smaller portion, that will be cheaper.' },
        { say: 'Here is something with paneer.' },
      ],
      { diet: 'veg', budget: 1000 },
    );
    await u.say('add chole masala');
    const before = (await u.cart()).items[0].unit_price;
    const r = await u.say('Find me a cheaper alternative.');
    expect(r.engine).toBe('rules');
    expect((await u.cart()).items[0].unit_price).toBeLessThan(before);
    expect(r.meta.preview).toBeTruthy();
    expect(await u.orders()).toEqual([]);
    // More than a comparison of prices is the model's work.
    expect((await u.say('something cheaper with paneer, and less spicy')).engine).not.toBe('rules');
  });
  it('answers picks, addresses and dish facts from the record', async () => {
    const u = await start([
      { call: [['search_restaurants', { query: 'chole' }]] },
      { say: 'Chole Masala fits. Shall I add it?' },
    ]);
    const shown = await u.say('show me some chole');
    expect(shown.meta.options).toHaveLength(1);
    const facts = await u.say('does it contain dairy?');
    expect(facts.reply).toMatch(/Listed allergens|No allergens are listed/);
    const picked = await u.say("I'll have the Chole Masala");
    expect(picked.meta.preview.preview.items[0].dish_id).toBe('d-chole');
    const moved = await u.say('deliver to 22 Church Street');
    expect(moved.reply).toContain('22 Church Street');
    expect([facts, picked, moved].map((r) => [r.engine, r.meta.usage])).toEqual(
      Array(3).fill(['rules', null]),
    );
    expect(u.llm.seen).toHaveLength(2);
  });
});

it.each(['make it two', 'remove it'])(
  'asks what "%s" means when there is nothing to change, instead of letting a model choose',
  async (text) => {
    const u = await start([{ call: [add] }]);
    const r = await u.say(text);
    expect(r.reply).toMatch(/cart is empty.*\?/i);
    expect([
      r.engine,
      u.llm.seen.length,
      r.meta.tools.some((t: Loose) => t.name === 'add_to_cart'),
    ]).toEqual(['rules', 0, false]);
  },
);
it('lets the model make it two when there is something to change', async () => {
  const u = await start([{ call: [add] }, { say: 'Added.' }, { say: 'How about that?' }]);
  await u.say('one chole masala');
  const before = u.llm.seen.length;
  await u.say('make it two');
  expect(u.llm.seen.length).toBeGreaterThan(before);
});

describe('the conversation so far', () => {
  it('is quoted with what was done, and without old bills', async () => {
    const u = await start([
      { call: [['add_to_cart', { dish_id: 'd-chole', review: true, say: 'A mild one.' }]] },
      { say: 'Rated 4.5.' },
    ]);
    await u.say('chole please');
    await u.say('is that place any good?');
    const sent = u.llm.seen.at(-1)!;
    expect(sent).toHaveLength(1);
    const text = (sent[0] as { text: string }).text;
    const { earlier } = JSON.parse(/<context>(.*)<\/context>/s.exec(text)![1]!) as Loose;
    expect(earlier).toEqual([
      { user: 'chole please' },
      { you: 'A mild one.', did: ['add_to_cart', 'preview_order'] },
    ]);
  });
});

describe('with real adapters and a mocked provider API', () => {
  async function withApis(first: Answer[], second: Answer[], env: Loose = {}) {
    const [a, b] = [await mockLlm(first), await mockLlm(second)];
    const o = { apiKey: 'k-secret-123456', effort: 'low', timeoutMs: 2000 } as const;
    s = await startServer({ GENIE_RATE_LIMIT_WAIT_MS: '0', ...env }, [
      new GroqProvider('openai/gpt-oss-120b', { ...o, baseUrl: a.url }),
      new GeminiProvider('gemini-3.5-flash-lite', { ...o, baseUrl: b.url }),
    ]);
    const token = await s.evalToken();
    const close = () => Promise.all([a.close(), b.close()]);
    return { a, b, token, close, ...(await s.chat(token)) };
  }
  const out: Answer = {
    status: 429,
    body: { error: { message: 'Limit: requests per day (RPD)' } },
  };
  const addCall: Answer = { calls: [['add_to_cart', { dish_id: 'd-chole', review: true }]] };

  it('moves to the second provider in the middle of a turn', async () => {
    const u = await withApis(
      [{ calls: [['search_restaurants', { query: 'chole' }]] }, out],
      [addCall],
    );
    const r = await u.say('order some chole');
    expect(r.engine).toBe('gemini:gemini-3.5-flash-lite');
    expect(r.meta.preview.preview.items[0].dish_id).toBe('d-chole');
    expect(r.meta.usage).toMatchObject({
      requests: 3,
      errors: [{ provider: 'groq', kind: 'quota' }],
    });
    // The second provider was given the first one's search and its result.
    expect(u.b.seen[0]!.body.messages.at(-1)).toMatchObject({ role: 'tool' });
    const status = await s!.api('GET', '/api/genie', { token: u.token });
    expect(status.body).toMatchObject({
      engine: 'gemini:gemini-3.5-flash-lite',
      providers: [{ provider: 'groq', ready: false, reason: 'quota' }, { ready: true }],
    });
    expect(JSON.stringify(status.body)).not.toContain('secret');
    await u.close();
  });
  it.each<[string, Answer]>([
    ['out of quota', out],
    ['refusing the key', { status: 401, body: { error: { message: 'bad key' } } }],
    ['down', { status: 503, body: 'down' }],
    ['talking nonsense', { body: '<html>' }],
    ['charging', { text: 'x', headers: { 'x-ratelimit-limit-tokens': '250000' } }],
  ])('orders with the rules engine when every provider is %s', async (_, bad) => {
    const second = 'headers' in bad ? out : bad;
    const u = await withApis([bad, bad], [second, second]);
    const r = await u.say('order chole masala');
    expect(r.engine).toBe('rules (model unavailable)');
    expect(r.meta.preview.preview.items[0].dish_id).toBe('d-chole');
    expect((await u.say('yes')).meta.order.status).toBe('PLACED');
    // Shopping by hand never depended on a model.
    expect((await s!.api('GET', '/api/cart', { token: u.token })).status).toBe(200);
    await u.close();
  });
  it('drops the history when a request is too long, and goes on', async () => {
    const long = { status: 413, body: { error: { message: 'Request too large' } } };
    const u = await withApis(
      [{ text: 'We have many dishes. What do you like?' }, long, addCall],
      [long],
    );
    await u.say('hi there, what can I eat');
    const r = await u.say('order some chole');
    expect(r.meta.preview.preview.items).toHaveLength(1);
    const quotes = u.a.seen.map((x) => x.body.messages.at(-1).content.includes('"earlier"'));
    expect(quotes).toEqual([false, true, false]);
    await u.close();
  });
});

const unavailable = (kind: FailureKind) => new ProviderError('scripted', 'test', kind, 'x');
it('does not lose a limit when the model fails after it was stated', async () => {
  const u = await start([unavailable('auth')], { budget: 1000 });
  const r = await u.say('order chole masala, I am allergic to peanuts');
  expect(r.engine).toBe('rules (model unavailable)');
  expect((await u.cart()).limits.allergens).toEqual(['peanut']);
});

it('only corrects false claims', () => {
  const none = { placed: null, trace: [] };
  expect(truthful('Your order has been placed.', none)).toMatch(/Correction/);
  expect(truthful('Shall I place this order?', none)).toBe('Shall I place this order?');
  expect(
    truthful('Your order was placed at 5pm.', {
      placed: null,
      trace: [{ name: 'track_order', args: {}, ok: true, ms: 1 }],
    }),
  ).not.toMatch(/Correction/);
});
