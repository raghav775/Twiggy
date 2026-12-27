import type pg from 'pg';
import type { Config } from '../config.js';
import { type Diet, stricterDiet } from '../domain/diet.js';
import { AppError, notFound } from '../errors.js';
import type { Log } from '../mcp/server.js';
import { allergenLabel } from '../domain/allergens.js';
import { mealTime } from '../domain/mealtime.js';
import { cartOwner } from '../services/groups.js';
import { getProfile } from '../services/auth.js';
import { type CartView, viewCart } from '../services/cart.js';
import { briefCart, redact } from './brief.js';
import { type LlmResult, runLlm } from './llm.js';
import { isConfirmation, isDecline, type Limits, parse, type Parsed } from './nlu.js';
import { type ChainStatus, ProviderChain, type Turn } from './providers/chain.js';
import type { LlmProvider } from './providers/types.js';
import { cartText, onlyPicks, placedText, runRules } from './rules.js';
import { type GenieEvent, type GenieState, newState, Session } from './session.js';

/** How much of the conversation travels with each request. Free tiers count every token. */
const HISTORY = 8;
const HISTORY_CHARS = 500;
/** Requests to a model in one turn. An order takes two or three. */
const MAX_STEPS = 8;

export interface TurnResult {
  reply: string;
  engine: string;
  meta: Record<string, unknown>;
}

export class Genie {
  private readonly chain: ProviderChain | null;
  constructor(
    private readonly pool: pg.Pool,
    private readonly config: Config,
    /** In the order they are tried. With none, the rules engine answers everything. */
    providers: LlmProvider[],
    private readonly mcpUrl: () => string,
    private readonly log: Log,
  ) {
    this.chain = providers.length
      ? new ProviderChain(providers, log, config.GENIE_RATE_LIMIT_WAIT_MS)
      : null;
  }
  /** What answers next, and why a configured provider may not. */
  get status(): { engine: string; providers: ChainStatus[] } {
    const providers = this.chain?.status ?? [];
    const next = providers.find((p) => p.ready);
    return { engine: next ? `${next.provider}:${next.model}` : 'rules', providers };
  }

  async create(userId: string): Promise<{ id: string }> {
    const { rows } = await this.pool.query(
      'INSERT INTO conversations (user_id,state) VALUES ($1,$2) RETURNING id',
      [userId, JSON.stringify(newState())],
    );
    return { id: rows[0].id };
  }
  async list(userId: string) {
    return (
      await this.pool.query(
        'SELECT id,title,updated_at FROM conversations WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 30',
        [userId],
      )
    ).rows;
  }
  async messages(userId: string, id: string) {
    const c = await this.pool.query('SELECT state FROM conversations WHERE id=$1 AND user_id=$2', [
      id,
      userId,
    ]);
    if (!c.rows[0]) throw notFound('That conversation');
    const { rows } = await this.pool.query(
      'SELECT role,content,meta,created_at FROM conversation_messages WHERE conversation_id=$1 ORDER BY id',
      [id],
    );
    return { stage: (c.rows[0].state as GenieState).stage, messages: rows };
  }

  async turn(o: {
    userId: string;
    token: string;
    conversationId: string;
    text: string;
    emit: (e: GenieEvent) => void;
    signal: AbortSignal;
  }): Promise<TurnResult> {
    const { rows } = await this.pool.query(
      `UPDATE conversations SET busy_until = now() + interval '3 minutes' WHERE id=$1 AND user_id=$2 AND (busy_until IS NULL OR busy_until < now()) RETURNING state`,
      [o.conversationId, o.userId],
    );
    if (!rows[0]) {
      await this.messages(o.userId, o.conversationId); // throws NOT_FOUND when it is not theirs
      throw new AppError('CONVERSATION_BUSY', 'Genie is still working on your last message.', 409);
    }
    try {
      return await this.run(o, { ...newState(), ...(rows[0].state as GenieState) });
    } finally {
      await this.pool.query('UPDATE conversations SET busy_until=NULL WHERE id=$1', [
        o.conversationId,
      ]);
    }
  }

  private async run(
    o: {
      userId: string;
      token: string;
      conversationId: string;
      text: string;
      emit: (e: GenieEvent) => void;
      signal: AbortSignal;
    },
    state: GenieState,
  ): Promise<TurnResult> {
    const history = (
      await this.pool.query(
        `SELECT role, content, meta->>'preview_text' AS bill, meta->'tools' AS tools
         FROM (SELECT * FROM conversation_messages WHERE conversation_id=$1 ORDER BY id DESC LIMIT ${HISTORY}) m ORDER BY id`,
        [o.conversationId],
      )
    ).rows as Past[];
    while (history[0]?.role === 'assistant') history.shift();
    await this.pool.query(
      `INSERT INTO conversation_messages (conversation_id,role,content) VALUES ($1,'user',$2)`,
      [o.conversationId, o.text],
    );

    if (state.pending && new Date(state.pending.expires_at) <= new Date()) state.pending = null;
    const signal = AbortSignal.any([o.signal, AbortSignal.timeout(this.config.GENIE_TIMEOUT_MS)]);
    const options: GenieEvent[] = [];
    const emit = (e: GenieEvent) => {
      if (e.type === 'options') options.push(e);
      o.emit(e);
    };
    const s = await Session.open({
      mcpUrl: this.mcpUrl(),
      token: o.token,
      state,
      userText: o.text,
      emit,
      maxCalls: this.config.GENIE_MAX_TOOL_CALLS,
      signal,
    });
    let engine = 'rules';
    const model = this.chain?.turn() ?? null;
    let answer: LlmResult | null = null;
    let reply: string;
    try {
      const {
        user_id: _id,
        email: _email,
        status: _status,
        ...profile
      } = await getProfile(this.pool, o.userId);
      s.tastes = profile;
      const direct = await this.answerPending(s);
      if (direct !== null) {
        [reply, engine] = [direct, 'confirmation'];
      } else {
        const { parsed, failed } = await this.recordLimits(s, o.userId, profile);
        if (failed) {
          // Going on without a limit the user just gave could make the order unsafe.
          reply = `I couldn't save that limit, so I haven't changed anything. ${failed}`;
          engine = 'limits';
        } else if (parsed.action === 'usual' && !profile.remember_orders) {
          reply =
            "You asked me not to use past orders for suggestions, so I won't look them up. You can change that in your profile, or tell me what you would like.";
          engine = 'preferences';
        } else if (
          model &&
          !needsNoModel(s, parsed) &&
          !(await this.isAboutNothing(s, o, parsed))
        ) {
          if (await this.isOverLimit(o.userId)) {
            [reply, engine] = [await runRules(s, parsed), 'rules (message limit)'];
          } else {
            const said = await this.modelTurn(model, s, o, profile, history, parsed, signal);
            [reply, engine, answer] = [said.reply, said.engine, said.answer];
          }
        } else reply = await runRules(s, parsed);
      }
      // A "yes" is only ever an answer to the preview directly above it. Once the conversation
      // has moved on, the preview has to be shown again before anything can be placed.
      if (!s.preview && state.pending && state.stage !== 'AWAITING_HIGH_VALUE_CONFIRMATION') {
        state.pending = null;
        if (state.stage === 'AWAITING_CONFIRMATION') s.setStage('MODIFYING_CART');
      }
      reply = truthful(reply, s);
      o.emit({ type: 'text', delta: reply });
    } finally {
      await s.close().catch(() => undefined);
      await this.pool.query(
        'UPDATE conversations SET state=$2, updated_at=now(), title=CASE WHEN title=$4 THEN $3 ELSE title END WHERE id=$1',
        [o.conversationId, JSON.stringify(state), o.text.slice(0, 60), 'New conversation'],
      );
    }
    const last = options.at(-1);
    const meta = {
      engine,
      tools: s.trace,
      preview: s.preview,
      preview_text: s.previewText,
      order: s.placed,
      options: last?.type === 'options' ? last.options : null,
      usage: model?.requests
        ? {
            provider: model.current?.name ?? null,
            model: model.current?.model ?? null,
            requests: model.requests,
            input_tokens: answer?.usage.inputTokens ?? null,
            output_tokens: answer?.usage.outputTokens ?? null,
            cost_usd: answer?.usage.costUsd ?? null,
            errors: model.errors,
            removed: answer?.removed.length ?? 0,
          }
        : null,
    };
    await this.pool.query(
      `INSERT INTO conversation_messages (conversation_id,role,content,meta) VALUES ($1,'assistant',$2,$3)`,
      [o.conversationId, reply, JSON.stringify(meta)],
    );
    return { reply, engine, meta };
  }

  /** Whether this user has had their share of the free model allowance for the hour. */
  private async isOverLimit(userId: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id
       WHERE c.user_id=$1 AND m.created_at > now() - interval '1 hour' AND jsonb_typeof(m.meta->'usage')='object'`,
      [userId],
    );
    return rows[0].n >= this.config.GENIE_MODEL_MESSAGES_PER_HOUR;
  }

  /** A turn planned by a model, or by the rules engine when no model can answer. */
  private async modelTurn(
    model: Turn,
    s: Session,
    o: { userId: string; signal: AbortSignal },
    profile: Tastes,
    history: Past[],
    parsed: Parsed,
    signal: AbortSignal,
  ): Promise<{ reply: string; engine: string; answer: LlmResult | null }> {
    if (parsed.address) {
      // Set in code, so that the bill has the address and the provider does not.
      const r = await s.call<CartView>('set_delivery_address', { line: parsed.address });
      if (!r.ok) return { reply: r.error.message, engine: 'rules', answer: null };
      s.notes.add(`I'll deliver to ${r.data.delivery_address.line}.`);
    }
    // Saving limits and the address counts as a change. Only what the model does matters below.
    const before = s.trace.length;
    // "Order 10 dosas" may be answered with suggestions. Picking one is handled in code and needs the 10.
    if (parsed.action === 'order' && parsed.terms.length) s.state.wanted = parsed.quantity;
    try {
      const answer = await this.askModel(model, s, o.userId, profile, history, parsed, signal);
      if (s.trace.slice(before).some((t) => t.ok && t.name === 'add_to_cart'))
        s.state.wanted = null;
      // The next message is then read as an address, and goes on with what was asked for before it.
      const choosing = s.state.stage === 'RECOMMENDING' && s.state.options.length > 0;
      const asksWhere =
        !choosing &&
        !s.cart?.items.length &&
        /\b(?:address|street)\b/i.test(answer.reply) &&
        answer.reply.includes('?');
      s.state.asked = asksWhere ? 'address' : null;
      const engine = `${model.current!.name}:${model.current!.model}`;
      if (answer.removed.length)
        this.log.warn({ engine, removed: answer.removed }, 'unsupported statements removed');
      return { reply: [...s.notes, answer.reply].join(' '), engine, answer };
    } catch (e) {
      if (o.signal.aborted) throw e;
      this.log.error({ err: e }, 'no model could answer');
      const engine = 'rules (model unavailable)';
      if (!s.changedCart(before)) return { reply: await runRules(s, parsed), engine, answer: null };
      const c = await s.call<CartView>('view_cart').catch(() => null);
      const reply = `I lost my train of thought partway through, so please check before we go on. ${c?.ok ? cartText(c.data) : 'Your cart is shown on the right.'}`;
      return { reply, engine, answer: null };
    }
  }

  /**
   * "Make it two" with nothing in the cart and nothing suggested. A model was once so keen to help that
   * it picked a dish itself, so the question back is asked in code.
   */
  private async isAboutNothing(s: Session, o: { userId: string }, p: Parsed): Promise<boolean> {
    if (p.action !== 'set_quantity' && p.action !== 'remove') return false;
    if (p.terms.length || p.category || s.state.options.length) return false;
    return !(await viewCart(this.pool, o.userId)).items.length;
  }

  /**
   * Free tiers may keep what they are sent, so a model gets the city but not the street, and neither
   * names nor contact details.
   */
  private async askModel(
    model: Turn,
    s: Session,
    userId: string,
    profile: Tastes,
    history: Past[],
    parsed: Parsed,
    signal: AbortSignal,
  ): Promise<LlmResult> {
    const { state } = s;
    const cart = await viewCart(this.pool, userId);
    s.cart = cart;
    const addresses = [
      profile.address?.line,
      cart.delivery_address.line,
      parse(s.userText, state.asked === 'address').address,
    ];
    const clean = (text: string) =>
      redact(
        text,
        addresses.filter((a) => a != null),
      );
    const said = clean(s.userText);
    const context = {
      profile: {
        city: profile.city,
        diet: profile.diet,
        allergens: profile.allergens,
        budget: profile.budget,
        cuisines: profile.cuisines,
        spice_level: profile.spice_level,
        remember_orders: profile.remember_orders,
      },
      local_time: mealTime(new Date()).local,
      order_limits: state.limits,
      cart: briefCart(cart),
      ...(state.stage === 'RECOMMENDING' && state.options.length
        ? {
            suggested: state.options.map((x, i) => ({
              n: i + 1,
              dish_id: x.dish_id,
              name: x.name,
              restaurant: x.restaurant,
              price: x.price,
              spice: x.spice_level,
            })),
          }
        : {}),
      ...(state.pending ? { bill_awaiting_yes: true } : {}),
      ...(state.last_order_id ? { last_order_id: state.last_order_id } : {}),
      ...(s.notes.size ? { already_told_user: [...s.notes].map(clean) } : {}),
    };
    return runLlm(model, s, {
      history: history.map((m) => ({
        role: m.role,
        content: clean(forHistory(m)),
        did: (m.tools ?? []).filter((t) => t.ok && !READS.test(t.name)).map((t) => t.name),
      })),
      wantsChange: ['set_quantity', 'swap', 'remove', 'clear', 'add'].includes(parsed.action),
      wantsFood: parsed.action === 'order' || parsed.action === 'recommend',
      context,
      text: /^\W*\[saved address\]\W*$/.test(said)
        ? '(The user gave the delivery address. It is saved. Go on with what they asked for before.)'
        : said,
      signal,
      maxSteps: MAX_STEPS,
    });
  }

  /** A plain yes or no to a preview is handled in code, whichever engine is configured. */
  private async answerPending(s: Session): Promise<string | null> {
    const p = s.state.pending;
    if (!p) return null;
    if (isDecline(s.userText)) {
      s.state.pending = null;
      s.setStage('MODIFYING_CART');
      return "No problem, I haven't placed anything. Your cart is saved. Tell me what to change.";
    }
    if (!isConfirmation(s.userText, s.state.pending?.total)) return null;
    const r = await s.call('place_order');
    if (r.ok && s.placed) {
      return placedText(s.placed);
    }
    if (r.ok) return null;
    if (r.error.code === 'NEEDS_HIGH_VALUE_CONFIRMATION') {
      return `This order comes to **₹${p.total.toLocaleString('en-IN')}**, which is above ₹2,000${p.over_budget ? ` and over your usual ₹${s.tastes.budget.toLocaleString('en-IN')} budget` : ''}, so I need you to confirm once more. Reply "yes, place the order" to go ahead at that amount.`;
    }
    const again = await s.call<{ preview: never }>('preview_order');
    return `I didn't place the order. ${r.error.message.replace(/ Call preview_order.*$/, '')}${again.ok ? `\n\nHere is the updated order:\n${cartText(again.data.preview)}\n\nShall I place it?` : ` ${again.error.message}`}`;
  }

  /** Limits the user states are recorded with the server before any engine acts on the message. */
  private async recordLimits(
    s: Session,
    userId: string,
    profile: { diet: Diet; allergens: string[] },
  ): Promise<{ parsed: Parsed; failed: string | null }> {
    const parsed = parse(s.userText, s.state.asked === 'address');
    const l = parsed.limits;
    const { lasting, limits: st } = s.state;
    const { rows } = await this.pool.query(
      `SELECT constraints, EXISTS (SELECT 1 FROM cart_items i JOIN carts c ON c.id=i.cart_id WHERE c.user_id=$2 AND i.added_by=$1) AS has
       FROM carts WHERE user_id=$1`,
      [userId, await cartOwner(this.pool, userId)],
    );
    const next: Record<string, unknown> = {};
    // The limits belong to the cart. It may have been changed elsewhere, or by another conversation,
    // and placing an order clears it, so what the user said about themselves is put back.
    const saved = rows[0].constraints as Pick<Limits, 'diet' | 'allergens'> & {
      max_total?: number | null;
      max_eta_minutes?: number | null;
    };
    const had = saved.allergens?.length ?? 0;
    for (const k of ['max_total', 'max_eta_minutes', 'diet', 'allergens'] as const) delete st[k];
    if (saved.max_total != null) st.max_total = saved.max_total;
    if (saved.max_eta_minutes != null) st.max_eta_minutes = saved.max_eta_minutes;
    const diet = lasting.diet ? stricterDiet(lasting.diet, saved.diet) : saved.diet;
    if (diet) st.diet = diet;
    if (diet && diet !== saved.diet) next.diet = diet;
    const allergens = merge(saved.allergens, lasting.allergens);
    if (allergens.length) st.allergens = allergens;
    if (allergens.length !== had) next.allergens = allergens;

    const { allergens: freed, diet: anyDiet } = parsed.takenBack;
    if (freed.length) {
      lasting.allergens = (lasting.allergens ?? []).filter((a) => !freed.includes(a));
      next.allergens = allergens.filter((a) => !freed.includes(a));
      if (allergens.some((a) => !freed.includes(a))) st.allergens = next.allergens as string[];
      else delete st.allergens;
      const kept = freed.filter((a) => profile.allergens.includes(a)).map(allergenLabel);
      s.notes.add(
        kept.length
          ? `Your profile lists an allergy to ${kept.join(' and ')}, so I'll keep leaving that out. You can change it in your profile.`
          : `Okay, dishes with ${freed.map(allergenLabel).join(' and ')} are allowed again.`,
      );
    }
    if (anyDiet) {
      delete lasting.diet;
      delete st.diet;
      next.diet = null;
      s.notes.add(
        profile.diet === 'nonveg'
          ? 'Okay, the menu is open to every diet again.'
          : `Your profile says ${profile.diet}, so I'll keep to that. You can change it in your profile.`,
      );
    }
    if (parsed.lasting.diet) lasting.diet = stricterDiet(parsed.lasting.diet, lasting.diet);
    if (parsed.lasting.allergens)
      lasting.allergens = merge(lasting.allergens, parsed.lasting.allergens);

    // "Add a drink under 100" limits the drink, not the whole order.
    const wholeOrder =
      !rows[0].has || parsed.action === 'refine' || (parsed.action === 'order' && !parsed.category);
    if (l.maxPrice !== undefined && wholeOrder) next.max_total = st.max_total = l.maxPrice;
    if (l.maxEta !== undefined) next.max_eta_minutes = st.max_eta_minutes = l.maxEta;
    if (l.allergens) next.allergens = st.allergens = merge(st.allergens, l.allergens);
    if (l.diet === 'nonveg') {
      st.nonveg_only = true;
      // "Veg biryani" was about that dish. "I'm vegetarian" was about the user, and stays.
      if (lasting.diet)
        s.notes.add(
          `You told me you eat ${lasting.diet}, so I'm keeping to that. If that has changed, say "I eat non-veg".`,
        );
      else if (st.diet) {
        delete st.diet;
        next.diet = null;
      }
    } else if (l.diet) {
      next.diet = st.diet = stricterDiet(l.diet, st.diet);
      delete st.nonveg_only;
    }
    if (l.minSpice !== undefined || l.maxSpice !== undefined)
      [st.min_spice, st.max_spice] = [l.minSpice ?? null, l.maxSpice ?? null];
    if (l.minRating !== undefined) st.min_rating = l.minRating;
    // Asking for something by name again takes it off the list.
    const avoid = [...new Set([...(st.avoid ?? []), ...parsed.avoid])].filter(
      (w) => !parsed.terms.includes(w),
    );
    if (avoid.length) st.avoid = avoid;
    else delete st.avoid;
    if (parsed.avoid.length)
      s.notes.add(
        `I'll skip dishes that name ${parsed.avoid.join(' or ')}, but restaurants don't always list ingredients, so please ask them if it matters.`,
      );
    if (!Object.keys(next).length) return { parsed, failed: null };
    const r = await s.call('set_order_limits', next);
    return { parsed, failed: r.ok ? null : r.error.message };
  }
}

type Tastes = Omit<Awaited<ReturnType<typeof getProfile>>, 'user_id' | 'email' | 'status'>;
interface Past {
  role: 'user' | 'assistant';
  content: string;
  bill: string | null;
  tools: { name: string; ok: boolean }[] | null;
}
const READS = /^(?:search|get|view|list|track)_/;
/** An earlier message, short enough to send along. The current cart travels separately. */
function forHistory(m: Past): string {
  // What was said above a bill is enough: the bill itself is out of date by now.
  const at = m.bill ? m.content.indexOf(m.bill) : -1;
  let text = at < 0 ? m.content : m.content.slice(0, at).trim();
  const address = m.role === 'user' ? parse(m.content).address : null;
  text = redact(text, address ? [address] : [])
    .replace(/(arriving in about \d+ min) at .*/g, '$1.')
    .replace(/((?:deliver|go) to) .*?\.(?=\s|$)/g, '$1 the saved address.');
  return text.length > HISTORY_CHARS ? `${text.slice(0, HISTORY_CHARS)}…` : text;
}

/**
 * Turns that code answers exactly, so that no model is asked: a tap on a suggestion, an address for
 * the cart, an invite code, and what a dish contains, which must come from the restaurant's record
 * alone. An address that a model asked for before adding anything is only half of the request.
 */
function needsNoModel(s: Session, p: Parsed): boolean {
  if (p.action === 'address') return s.state.asked !== 'address';
  if (p.action === 'group_join' || onlyPicks(s, p)) return true;
  const something = ['RECOMMENDING', 'MODIFYING_CART', 'AWAITING_CONFIRMATION'];
  if (!something.includes(s.state.stage)) return false;
  // "Anything cheaper?" is arithmetic on what is there. With any other wish in it, it is not.
  const { terms, avoid, target, limits } = p;
  const nothingElse =
    !terms.length && !avoid.length && !target.length && !Object.keys(limits).length;
  return p.action === 'about' || (p.action === 'refine' && p.relative === 'cheaper' && nothingElse);
}

const merge = (a: string[] | undefined, b: string[] | undefined) =>
  [...new Set([...(a ?? []), ...(b ?? [])])].sort();

/** What a reply may only claim when it really happened, and the tools that make it true. */
const CLAIMS: { says: RegExp; needs: string[]; correction: string }[] = [
  {
    says: /\border\b[^.!?\n]{0,40}\b(?:has been|is|was|successfully)\s+(?:now\s+)?(?:successfully\s+)?placed\b|\bI(?:'ve| have)? placed (?:your|the) order\b|\border placed\b/i,
    // Talking about an earlier order that was just looked up is fine.
    needs: ['place_order', 'track_order', 'list_orders', 'cancel_order'],
    correction:
      'no new order was placed in this step.** Nothing is ordered until you confirm a preview.',
  },
  {
    says: /\border\b[^.!?\n]{0,40}\b(?:has been|is|was)\s+(?:now\s+)?(?:successfully\s+)?cancell?ed\b|\bI(?:'ve| have)? cancell?ed\b/i,
    needs: ['cancel_order', 'track_order', 'list_orders'],
    correction: 'no order was cancelled in this step.**',
  },
  {
    says: /\bI(?:'ve| have)? (?:just |now )?(?:added|removed|swapped|replaced)\b/i,
    needs: ['add_to_cart', 'update_cart_item', 'clear_cart', 'leave_group_order'],
    correction: 'your cart was not changed in this step.**',
  },
];

export function truthful(reply: string, s: Pick<Session, 'placed' | 'trace'>): string {
  const wrong = CLAIMS.filter(
    (c) => c.says.test(reply) && !s.trace.some((t) => t.ok && c.needs.includes(t.name)),
  );
  return [reply, ...wrong.map((c) => `**Correction: ${c.correction}`)].join('\n\n');
}
