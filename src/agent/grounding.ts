import { rupees, SERVICE_FEE_PAISE, HIGH_VALUE_PAISE } from '../domain/pricing.js';
import type { Option } from './session.js';

/**
 * What a model writes is checked against what the tools returned, before anyone reads it. Suggestions
 * are rewritten from the tool's own data, and a price or an order id from nowhere is taken out.
 */
const plain = (s: string) =>
  ` ${s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;
const base = (name: string) => name.replace(/\s*\([^)]*\)\s*$/, '');
const AMOUNT =
  /(?:₹|\brs\.?|\binr)\s?(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s?(?:rupees|rs\b|\/-)/gi;
const ORDER_ID = /\bTWG-[\w-]+/gi;
const LIST_LINE = /^\s*(?:[-*•|]|\d+[.)])\s*/;
const BILL_LINE = /\b(?:total|subtotal|delivery|service|fees?|budget|limit)\b/i;

const amountsIn = (text: string) =>
  [...text.matchAll(AMOUNT)].map((m) => Number((m[1] ?? m[2])!.replace(/,/g, '')));

/** The dishes a piece of text names, in the order it names them. Only known dishes can be found. */
export function mentioned(text: string, known: Option[], near = text): Option[] {
  let left = plain(text);
  const around = plain(near);
  const prices = amountsIn(text);
  const hits: { at: number; option: Option }[] = [];
  // Full names go first: "Pav Bhaji (Large)" says more than "Pav Bhaji".
  for (const short of [false, true]) {
    const nameOf = (o: Option) => (short ? base(o.name) : o.name);
    const names = [...new Set(known.map(nameOf))].sort((a, b) => b.length - a.length);
    for (const name of names) {
      const needle = plain(name);
      if (needle.trim().length < 3) continue;
      for (let at = left.indexOf(needle); at >= 0; at = left.indexOf(needle)) {
        // Blanked out, so that "Masala Dosa" is not found again inside "Cheese Masala Dosa".
        left = `${left.slice(0, at)} ${'#'.repeat(needle.length - 2)} ${left.slice(at + needle.length)}`;
        const score = (o: Option) =>
          (plain(text).includes(plain(o.restaurant)) ? 4 : 0) +
          (prices.includes(o.price) ? 2 : 0) +
          (around.includes(plain(o.restaurant)) ? 1 : 0);
        const same = known.filter((o) => nameOf(o) === name);
        hits.push({ at, option: same.reduce((a, b) => (score(b) > score(a) ? b : a)) });
      }
    }
  }
  return [...new Set(hits.sort((a, b) => a.at - b.at).map((h) => h.option))];
}

const MONEY = new Set([
  'price',
  'with_fees',
  'unit_price',
  'item_total',
  'subtotal',
  'delivery_fee',
  'service_fee',
  'total',
  'budget',
  'max_total',
  'max_price',
  'over_budget_by',
]);
/** Below this a figure is a fee or a count, and its multiples would excuse almost any price. */
const SMALL = 30;
/** Every amount of money the model was shown. Nothing else may appear in a reply. */
export class Amounts {
  private readonly known = new Set([rupees(SERVICE_FEE_PAISE), rupees(HIGH_VALUE_PAISE)]);
  private readonly limits = new Set<number>();
  private seen = '';

  /** Tool results and context: only the fields that hold money count. */
  data(value: unknown, key = ''): this {
    if (typeof value === 'number' && MONEY.has(key)) {
      this.known.add(value);
      if (key === 'budget' || key === 'max_total') this.limits.add(value);
    } else if (typeof value === 'string') this.text(value);
    else if (value !== null && typeof value === 'object')
      for (const [k, v] of Object.entries(value)) this.data(v, Array.isArray(value) ? key : k);
    return this;
  }
  /** Messages and errors: amounts written out. `all` also takes bare numbers, as users type them. */
  text(text: string, all = false): this {
    const numbers = all
      ? (text.replace(/(?<=\d),(?=\d)/g, '').match(/\d+(?:\.\d+)?/g) ?? []).map(Number)
      : amountsIn(text);
    numbers.forEach((n) => this.known.add(n));
    if (all) numbers.filter((n) => n >= SMALL).forEach((n) => this.limits.add(n));
    this.seen += ` ${text.toLowerCase()}`;
    return this;
  }
  private supports(n: number) {
    if (this.known.has(n)) return true;
    // "₹480 for two" and "₹40 over your budget" are arithmetic on real figures.
    for (let q = 2; q <= 10; q++)
      if (n % q === 0 && n / q >= SMALL && this.known.has(n / q)) return true;
    return [...this.limits].some((l) => this.known.has(l + n) || this.known.has(l - n));
  }
  /** Amounts and order ids in the text that nothing the model was shown accounts for. */
  unsupported(text: string): string[] {
    return [
      ...amountsIn(text)
        .filter((n) => !this.supports(n))
        .map((n) => `₹${n}`),
      ...(text.match(ORDER_ID) ?? []).filter((id) => !this.seen.includes(id.toLowerCase())),
    ];
  }
}

export interface Grounded {
  text: string;
  /** What the reply suggests, in the order it does, for the cards in the app. */
  options: Option[];
  /** What was taken out, for the log and the evaluation reports. */
  removed: string[];
}

/**
 * Models write curly quotes, special hyphens and narrow spaces. The checks on a reply look for plain
 * ones, so "I've placed" must not slip past them because of its apostrophe.
 */
const typed = (s: string) =>
  s
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010\u2011]/g, '-')
    .replace(/[\u00a0\u2007\u2009\u202f]/g, ' ')
    .replace(/[\u200b\u2060\ufeff]/g, '')
    .replace(/(?:₹|\bRs\.?|\bINR) (?=\d)/g, '₹');

export function ground(
  reply: string,
  known: Option[],
  amounts: Amounts,
  line: (o: Option, n: number) => string,
): Grounded {
  reply = typed(reply);
  const listed: Option[] = [];
  const loose: Option[] = [];
  const removed: string[] = [];
  const out: string[] = [];
  for (const l of reply.split('\n')) {
    if (LIST_LINE.test(l)) {
      const [first] = mentioned(l, known, reply);
      if (first) {
        if (!listed.includes(first)) out.push(line(first, listed.push(first)));
        continue;
      }
      // A suggestion with a price, for a dish that no tool returned.
      if (amountsIn(l).length && !BILL_LINE.test(l)) {
        removed.push(l.trim().slice(0, 120));
        continue;
      }
      if (/^\s*\|/.test(l)) continue;
    }
    const kept = l.split(/(?<=[.!?])\s+(?=\S)/).filter((sentence) => {
      const bad = amounts.unsupported(sentence);
      removed.push(...bad);
      return !bad.length;
    });
    if (l.trim() && !kept.length) continue;
    const text = kept.join(' ');
    loose.push(...mentioned(text, known, reply));
    out.push(text);
  }
  return {
    text: out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    options: listed.length ? listed : [...new Set(loose)],
    removed,
  };
}
