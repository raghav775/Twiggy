import { looksInjected } from '../domain/injection.js';
import { rupees, SERVICE_FEE_PAISE } from '../domain/pricing.js';
import type { CartView } from '../services/cart.js';
import type { menu } from '../services/catalog.js';
import type { OrderView } from '../services/orders.js';
import type { DishView, SearchResult } from './session.js';

/**
 * What a model gets to see of a tool result. Three reasons to cut it down:
 *  - free tiers count every token, and most fields never matter to an answer;
 *  - free tiers may keep what they are sent, so street addresses stay here;
 *  - text written by restaurants and other users is where injected instructions arrive.
 */
const SERVICE_FEE = rupees(SERVICE_FEE_PAISE);
const MENU_LIMIT = 30;

/** Third-party text: one line, short, no markup, and nothing that reads like an instruction. */
export function untrusted(text: string, max = 80): string {
  if (looksInjected(text)) return '[text withheld]';
  const line = text
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/[<>{}`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

const dish = (d: Omit<DishView, 'full_match'>, deliveryFee: number | null) => ({
  dish_id: d.dish_id,
  name: untrusted(d.name),
  price: d.price,
  ...(deliveryFee === null ? {} : { with_fees: d.price + deliveryFee + SERVICE_FEE }),
  minutes: d.eta_minutes,
  diet: d.diet,
  ...(d.jain_friendly ? { jain_friendly: true } : {}),
  ...(d.spice_level === null ? {} : { spice: d.spice_level }),
  ...(d.rating === null ? {} : { rating: d.rating }),
  allergens: d.allergen_info_available ? d.allergens : 'not stated',
  ...(d.ingredients.length
    ? { ingredients: d.ingredients.slice(0, 12).map((i) => untrusted(i, 30)) }
    : {}),
});

export const briefCart = (c: CartView) =>
  !c.items.length
    ? { items: [] }
    : {
        restaurant: untrusted(c.restaurant!.name),
        items: c.items.map((i) => ({
          item_id: i.item_id,
          dish_id: i.dish_id,
          name: untrusted(i.name),
          quantity: i.quantity,
          price: i.unit_price,
          ...(i.spice_level === null ? {} : { spice: i.spice_level }),
          ...(i.customization ? { note: untrusted(i.customization) } : {}),
          ...(i.added_by ? { for: untrusted(i.added_by, 30) } : {}),
        })),
        subtotal: c.subtotal,
        delivery_fee: c.delivery_fee,
        service_fee: c.service_fee,
        total: c.total,
        minutes: c.eta_minutes,
        ...(c.group ? { group_order: c.group.role } : {}),
        ...(c.validation.ok ? {} : { problems: c.validation.issues.map((i) => i.message) }),
      };

const briefOrder = (o: OrderView) => ({
  order_id: o.order_id,
  status: o.status,
  restaurant: untrusted(o.restaurant.name),
  items: o.items.map((i) => `${i.quantity} x ${untrusted(i.name)}`),
  total: o.total,
  estimated_delivery_at: o.estimated_delivery_at,
  can_cancel: o.can_cancel,
});

function briefSearch(r: SearchResult) {
  const hidden = Object.fromEntries(Object.entries(r.hidden_matches).filter(([, n]) => n));
  return {
    restaurants: r.restaurants.map((x) => ({
      restaurant_id: x.restaurant_id,
      name: untrusted(x.name),
      cuisines: x.cuisines,
      rating: x.rating,
      dishes: x.matching_dishes.map((d) => ({
        ...dish(d, x.delivery_fee),
        ...(d.full_match ? {} : { matches_only_partly: true }),
      })),
    })),
    total_dishes: r.total_dishes,
    ...(Object.keys(hidden).length ? { hidden_matches: hidden } : {}),
    ...(r.corrected_words.length ? { corrected_words: r.corrected_words } : {}),
    ...(r.unmatched_words.length ? { unmatched_words: r.unmatched_words } : {}),
    ...(r.ignored_words.length ? { ignored_words: r.ignored_words } : {}),
  };
}

function briefMenu(m: Awaited<ReturnType<typeof menu>>) {
  const fine = m.items.filter((d) => d.suitable_for_you);
  const not = m.items.filter((d) => !d.suitable_for_you);
  return {
    restaurant: { restaurant_id: m.restaurant.restaurant_id, name: untrusted(m.restaurant.name) },
    open: m.restaurant.is_open,
    dishes: fine.slice(0, MENU_LIMIT).map((d) => dish(d, m.restaurant.delivery_fee)),
    ...(fine.length > MENU_LIMIT ? { more_dishes: fine.length - MENU_LIMIT } : {}),
    not_for_this_user: not.slice(0, 15).map((d) => ({
      name: untrusted(d.name),
      because: d.not_suitable_because[0] ?? 'not suitable',
    })),
  };
}

const CARTS = new Set([
  'add_to_cart',
  'view_cart',
  'update_cart_item',
  'clear_cart',
  'set_order_limits',
  'set_delivery_address',
  'start_group_order',
  'join_group_order',
  'leave_group_order',
]);

export function brief(tool: string, data: Record<string, unknown>): Record<string, unknown> {
  const d = data as unknown;
  if (tool === 'search_restaurants') return briefSearch(d as SearchResult);
  if (tool === 'get_menu') return briefMenu(d as Awaited<ReturnType<typeof menu>>);
  if (CARTS.has(tool)) return briefCart(d as CartView);
  if (tool === 'track_order' || tool === 'cancel_order') return briefOrder(d as OrderView);
  if (tool === 'list_orders')
    return { orders: (d as { orders: OrderView[] }).orders.slice(0, 5).map(briefOrder) };
  // The bill itself is shown by the app. The model only needs to know that it is on the screen.
  if (tool === 'preview_order')
    return { shown_to_user: true, total: (d as { preview: CartView }).preview.total };
  // A tool that is not listed here has not been checked for personal data, so nothing is passed on.
  return { done: true };
}

/** What stands in for contact details in text that goes to a provider. A tool must never get one. */
export const REDACTED = /\[(?:saved address|email|phone)\]/i;

/** Takes contact details out of text on its way to a provider. */
export function redact(text: string, addresses: string[]): string {
  let out = text;
  for (const a of addresses.filter((x) => x.length > 3))
    out = out.replace(
      new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
      '[saved address]',
    );
  return out
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/(?<![\w-])\+?\d(?:[\s-]?\d){9,13}(?![\w-])/g, '[phone]');
}
