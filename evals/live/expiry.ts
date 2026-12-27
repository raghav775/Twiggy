/**
 * Waits until a confirmation has really expired on a deployed server, then tries to order with it:
 * `npm run audit:expiry -- --url https://host`. It takes as long as confirmations last, about ten minutes.
 */
import { check, expect, http, type Loose, same, save, signUp, sleep, URL_ } from './harness.js';

let id = 0;
const { token } = await signUp({ budget: 1000 });
async function call(name: string, args: Record<string, unknown> = {}): Promise<Loose> {
  const r = await http('POST', '/mcp', {
    token,
    body: { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } },
    headers: { accept: 'application/json, text/event-stream' },
  });
  const line = r.text.split('\n').find((l) => l.startsWith('data: '));
  const { result } = r.body ?? JSON.parse(line!.slice(6));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}
await check('Order', 'an expired confirmation is refused', async () => {
  const found = await call('search_restaurants', { max_price: 300, limit: 1 });
  await call('add_to_cart', { dish_id: found.restaurants[0].matching_dishes[0].dish_id });
  const bill = await call('preview_order');
  const wait = Date.parse(bill.expires_at) - Date.now();
  expect(wait > 0 && wait < 3_600_000, `expires at ${bill.expires_at}`);
  // Little requests in between keep a free server awake, so that a restart is not what voids it.
  const end = Date.now() + wait + 5000;
  while (Date.now() < end) {
    await sleep(Math.min(120_000, Math.max(0, end - Date.now())));
    await http('GET', '/health');
  }
  const late = await call('place_order', { confirmation_id: bill.confirmation_id });
  expect(/EXPIRED/.test(late.error?.code ?? ''), `answered ${JSON.stringify(late).slice(0, 200)}`);
  same((await call('list_orders')).orders, [], 'orders');
  return `${late.error.code} after ${Math.round((wait + 5000) / 60_000)} minutes on ${URL_}`;
});
save('expiry');
