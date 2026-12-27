export interface Issue {
  code: string;
  message: string;
}
export interface CartItem {
  item_id: string;
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  item_total: number;
  customization: string | null;
  diet: string;
  added_by: string | null;
  yours: boolean;
}
export interface Group {
  role: 'host' | 'member';
  host: string;
  invite_code: string | null;
  people: { name: string; you: boolean; subtotal: number }[];
}
export interface Cart {
  group: Group | null;
  restaurant: { restaurant_id: string; name: string } | null;
  items: CartItem[];
  subtotal: number;
  delivery_fee: number;
  service_fee: number;
  total: number;
  eta_minutes: number | null;
  delivery_address: { label: string; line: string; city: string };
  limits: {
    diet: string;
    allergens: string[];
    budget: number;
    max_total: number | null;
    max_eta_minutes: number | null;
  };
  over_budget_by: number;
  validation: { ok: boolean; issues: Issue[] };
  requires_high_value_confirmation: boolean;
}
export interface Dish {
  dish_id: string;
  name: string;
  price: number;
  category: string | null;
  diet: string;
  jain_friendly: boolean;
  spice_level: number | null;
  allergens: string[];
  ingredients: string[];
  eta_minutes: number;
  rating: number | null;
  is_available: boolean;
  suitable_for_you: boolean;
  not_suitable_because: string[];
}
export interface Restaurant {
  restaurant_id: string;
  name: string;
  area: string | null;
  cuisines: string[];
  rating: number | null;
  is_open: boolean;
  distance_km: number;
  delivery_fee: number;
  matching_dishes: Dish[];
}
export interface Order {
  order_id: string;
  status: string;
  restaurant: { name: string };
  items: { dish_id: string; name: string; quantity: number; item_total: number }[];
  subtotal: number;
  delivery_fee: number;
  service_fee: number;
  total: number;
  placed_at: string;
  eta_minutes: number;
  estimated_delivery_at: string | null;
  delivery_address: { line: string; city: string };
  status_history: { status: string; at: string }[];
  can_cancel: boolean;
  simulation_speed: number;
}
export interface Profile {
  name: string;
  email: string;
  city: string;
  diet: string;
  allergens: string[];
  budget: number;
  cuisines: string[];
  spice_level: number | null;
  remember_orders: boolean;
  address: { line: string } | null;
}
export interface Option {
  dish_id: string;
  name: string;
  restaurant: string;
  price: number;
  eta_minutes: number;
  spice_level: number | null;
  rating: number | null;
  diet: string;
}
export interface Tool {
  id?: number;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'ok' | 'error';
  summary?: string;
  ms?: number;
}
export interface Meta {
  engine?: string;
  tools?: {
    name: string;
    args: Record<string, unknown>;
    ok: boolean;
    error?: string;
    ms: number;
  }[];
  preview?: { preview: Cart; expires_at: string } | null;
  preview_text?: string | null;
  order?: Order | null;
  options?: Option[] | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const HEADERS = { 'x-twiggy-client': 'web' };
/** A free host needs about a minute to wake a sleeping server, and holds the request meanwhile. */
const PATIENCE_MS = 100_000;

/** Aborts when nothing has happened for a while. AbortSignal.timeout cannot be put back to zero. */
function patience() {
  const abort = new AbortController();
  const wait = () => setTimeout(() => abort.abort(), PATIENCE_MS);
  let timer = wait();
  return {
    signal: abort.signal,
    again: () => {
      clearTimeout(timer);
      timer = wait();
    },
    done: () => clearTimeout(timer),
  };
}

let signedOut = () => {};
/** Called when the server no longer knows this session, whichever request finds out. */
export const onSignedOut = (fn: () => void) => void (signedOut = fn);

async function send(path: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(
      0,
      'OFFLINE',
      init.method === 'GET'
        ? 'Twiggy could not be reached. Check your connection and try again.'
        : 'Twiggy did not answer. Check your cart and orders before you try again.',
    );
  }
  if (res.ok) return res;
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !path.startsWith('/api/auth/')) signedOut();
  // Twiggy explains its errors. One without an explanation comes from the host in front of it.
  if (!data?.error && res.status >= 502 && res.status <= 504)
    throw new ApiError(
      res.status,
      'STARTING',
      'Twiggy is starting up. Give it a minute, then try again.',
    );
  throw new ApiError(
    res.status,
    data?.error?.code ?? 'ERROR',
    data?.error?.message ?? 'Something went wrong. Please try again.',
  );
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const limit = patience();
  try {
    const res = await send(path, {
      method,
      signal: limit.signal,
      headers: {
        ...HEADERS,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return (res.status === 204 ? null : await res.json().catch(() => null)) as T;
  } finally {
    limit.done();
  }
}

/** Reads something, and keeps trying for a while when the server is only just starting. */
export async function whenAwake<T>(path: string): Promise<T> {
  const until = Date.now() + PATIENCE_MS;
  for (;;) {
    try {
      return await api<T>('GET', path);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'STARTING') || Date.now() > until) throw e;
      await new Promise((ok) => setTimeout(ok, 3000));
    }
  }
}

/** Sends a chat message and hands over each server-sent event as it arrives. */
export async function streamTurn(
  id: string,
  text: string,
  on: (event: string, data: never) => void,
): Promise<void> {
  const limit = patience();
  try {
    const res = await send(`/api/genie/conversations/${id}/messages`, {
      method: 'POST',
      signal: limit.signal,
      headers: { ...HEADERS, accept: 'text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let finished = false;
    for (;;) {
      // A read that fails is a connection that dropped, which is handled the same as one that ended early.
      const { done, value } = await reader.read().catch(() => ({ done: true, value: '' }));
      if (done) break;
      limit.again();
      buffer += value;
      for (let i = buffer.indexOf('\n\n'); i >= 0; i = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const event = /^event: (.+)$/m.exec(frame)?.[1];
        const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (!event || !data) continue;
        const parsed = JSON.parse(data);
        if (event === 'error') throw new ApiError(500, parsed.code, parsed.message);
        if (event === 'done') finished = true;
        on(event, parsed as never);
      }
    }
    if (!finished)
      throw new ApiError(
        0,
        'INTERRUPTED',
        'The connection dropped before Genie finished. Check your cart and orders before you try again.',
      );
  } finally {
    limit.done();
  }
}

export const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
