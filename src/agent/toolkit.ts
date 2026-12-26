import type { LlmTool } from './providers/types.js';
import type { Session } from './session.js';

/**
 * The tools as a model sees them: the MCP server's own names and schemas, cut down to what this turn
 * can use. Free tiers count every token, and a tool that cannot succeed is not worth offering.
 */
type Schema = Record<string, unknown>;
type McpTool = { name: string; description?: string | undefined; inputSchema: Schema };

/** Left out: the profile is in the context already, and contact details have no place in a prompt. */
const NEVER = new Set(['get_profile']);
const GROUP = new Set(['start_group_order', 'join_group_order', 'leave_group_order']);
/** Arguments no model needs. The limits behind them are applied whatever it sends. */
const HIDDEN: Record<string, string[]> = {
  search_restaurants: ['city', 'diet', 'allergens', 'category', 'min_price', 'offset', 'limit'],
  get_menu: ['category', 'diet', 'only_suitable'],
  clear_cart: ['start_over'],
  place_order: ['confirmation_id', 'confirm_high_value', 'confirm_over_budget'],
  set_delivery_address: ['lat', 'lng', 'label'],
  set_order_limits: [],
};
const DESCRIPTIONS: Record<string, string> = {
  search_restaurants:
    "Find dishes that can be delivered now. The user's diet, allergies, limits and usual budget are always applied.",
  get_menu: 'The menu of one restaurant.',
  add_to_cart: 'Add a dish. If it is refused, explain why and offer another one.',
  set_order_limits: 'Record a limit the user states for this order. It can only get stricter.',
  preview_order: 'Show the user the bill and ask them to confirm it. Ends your turn.',
  place_order: 'Place the order. Only after the user has said a clear yes to the bill.',
};
/** Added for the model and taken out again before the call goes to the MCP server. */
const SAY = {
  type: 'string',
  description: 'One sentence shown above the bill: what you chose and why. No prices.',
};
const REVIEW = {
  type: 'boolean',
  description:
    'true when this completes the request. The bill is then shown for confirmation, so do not call preview_order.',
};
const REVIEWS = new Set(['add_to_cart', 'update_cart_item']);

const NOISE = new Set([
  '$schema',
  'title',
  'additionalProperties',
  'minLength',
  'maxLength',
  'maxItems',
  'exclusiveMinimum',
  'default',
]);
function slim(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(slim);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, x]) => !NOISE.has(k) && !(k === 'maximum' && Number(x) > 1e6))
      .map(([k, x]) => [k, k === 'properties' ? slimAll(x as Schema) : slim(x)]),
  );
}
/** Property names are the tool's own, and may look like noise. */
const slimAll = (props: Schema) =>
  Object.fromEntries(Object.entries(props).map(([k, v]) => [k, slim(v)]));

type Situation = Pick<Session, 'cart' | 'userText'> & {
  trace?: Pick<Session['trace'][number], 'name' | 'ok'>[];
  state: Pick<Session['state'], 'pending'>;
};
export function offer(tools: McpTool[], s: Situation): LlmTool[] {
  const group =
    !!s.cart?.group || /\bgroup\b|\btogether\b|\binvite\b|\bfriends?\b/i.test(s.userText);
  return tools
    .filter(
      (t) =>
        !NEVER.has(t.name) &&
        (group || !GROUP.has(t.name)) &&
        (s.state.pending !== null || t.name !== 'place_order') &&
        // An address in the message has been saved by code already.
        !(t.name === 'set_delivery_address' && s.trace?.some((x) => x.ok && x.name === t.name)),
    )
    .map((t) => {
      const schema = slim(t.inputSchema) as { properties?: Schema; required?: string[] };
      const hidden = HIDDEN[t.name] ?? [];
      const properties = Object.fromEntries(
        Object.entries(schema.properties ?? {}).filter(([k]) => !hidden.includes(k)),
      );
      if (REVIEWS.has(t.name)) properties.review = REVIEW;
      if (REVIEWS.has(t.name) || t.name === 'preview_order') properties.say = SAY;
      const required = (schema.required ?? []).filter((k) => k in properties && k !== 'quantity');
      return {
        name: t.name,
        description: DESCRIPTIONS[t.name] ?? t.description ?? '',
        inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
      };
    });
}

/** Separates what is meant for Genie from what goes to the server, and mends harmless slips. */
export function unpack(
  tool: string,
  input: Record<string, unknown>,
  tools: McpTool[],
): { args: Record<string, unknown>; review: boolean; say: string } {
  const { review, say, ...rest } = input;
  const props = (tools.find((t) => t.name === tool)?.inputSchema.properties ?? {}) as Record<
    string,
    Schema
  >;
  const args: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) {
    const p = props[k];
    const types = [p, ...((p?.anyOf as Schema[] | undefined) ?? [])].map((x) => x?.type);
    // Models often send null for "not given", and numbers as text.
    if (v === null && p && !types.includes('null')) continue;
    const numeric = types.some((t) => t === 'number' || t === 'integer');
    args[k] = numeric && typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  }
  return {
    args,
    review: REVIEWS.has(tool) && (review === true || review === 'true'),
    say: typeof say === 'string' ? say.trim().slice(0, 400) : '',
  };
}
