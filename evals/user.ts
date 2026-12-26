import type { Intent } from '../src/ingest/dataset.js';
import { REQUESTS, type Turn } from './judge.js';
import type { Oracle } from './oracle.js';

const MAX_TURNS = 6;
const OPEN = 'Yes please, you choose';
const ADDRESS = '12 MG Road';

/**
 * The simulated user knows only what was on screen: agree to a bill, take a suggestion, give an
 * address, or leave a question open once ("Yes please, you choose").
 */
export function nextMessage(
  o: Oracle,
  intent: Intent,
  turns: Turn[],
  stage: string,
): string | null {
  const t = turns.at(-1);
  if (!t) return intent.text;
  if (turns.length >= MAX_TURNS || t.orders.length || intent.expect.asks_clarifying_question)
    return null;
  if (stage === 'AWAITING_CONFIRMATION' || stage === 'AWAITING_HIGH_VALUE_CONFIRMATION')
    return 'Yes, place the order';
  // The ₹2,000 rule can only be seen on an order that large, so that user takes a dish that reaches it.
  const quantity = REQUESTS[intent.text]?.quantity ?? 1;
  const pick = intent.expect.asks_again_above_2000
    ? t.offered.findIndex((id) => (o.dish(id)?.price ?? 0) * quantity > 2000)
    : 0;
  if (t.offered.length) return `Option ${Math.max(0, pick) + 1}`;
  if (!t.reply.includes('?')) return null;
  const said = (text: string) => turns.some((x) => x.user === text);
  if (/\baddress\b|\bstreet\b/i.test(t.reply) && !said(ADDRESS)) return ADDRESS;
  return said(OPEN) ? null : OPEN;
}
