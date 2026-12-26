# Architecture

Twiggy Genie is one Node process (a modular monolith) on PostgreSQL. It serves the commerce API, the remote MCP endpoint and the web app from a single origin.

```mermaid
flowchart TB
  subgraph Clients
    WEB[Genie web app<br/>React]
    EXT[Desktop assistants, Cursor,<br/>any MCP client]
    API[API clients and evals]
  end
  subgraph Server[Node process]
    HTTP[HTTP API<br/>src/http/app.ts]
    GENIE[Genie agent<br/>src/agent]
    MCP["/mcp, Streamable HTTP<br/>src/mcp"]
    SVC[Services: auth, catalog, cart, orders<br/>src/services]
    GUARD[Guard and policy<br/>src/services/guard.ts]
    DOM[Domain rules: diet, allergens, pricing,<br/>ETA, hours, lifecycle<br/>src/domain]
    SIM[Order simulator<br/>every 2 s]
  end
  LLM[Free model providers<br/>optional: Groq, Gemini, OpenRouter]
  DB[(PostgreSQL)]
  WEB -->|cookie| HTTP
  API -->|bearer| HTTP
  EXT -->|bearer| MCP
  HTTP --> GENIE
  GENIE -->|MCP client over HTTP,<br/>the user's own token| MCP
  GENIE <--> LLM
  HTTP --> SVC
  MCP --> SVC
  SVC --> GUARD --> DOM
  SVC --> DB
  SIM --> DB
```

## Why it is shaped this way

- **One guard.** `dishIssues` and `evaluateCart` decide what is allowed. Search, cart, preview and placement all call them, so the web app, Genie and outside MCP clients cannot get different answers.
- **Genie has no private access.** It connects to `/mcp` as an ordinary MCP client with the user's token. Anything it can do, an outside client can do, and the other way round.
- **The model proposes, code decides.** Diet, allergies, budget, confirmation and ownership are checked in the services. Genie adds a second gate in `src/agent/session.ts` that ties `place_order` to what the user typed.
- **Plain SQL, not an ORM.** Placement depends on exact row locks, which are easier to see and test in SQL.
- **Stateless MCP.** Each request builds a server bound to one user, so nothing can leak between users and any instance can answer. `SERVE=mcp` runs a process with only `/mcp` and `/health`.

## Data model

Migrations are in `migrations/` and run at start-up under an advisory lock.

| Area      | Tables                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Accounts  | `users`, `user_profiles` (city, diet, allergens, budget), `user_preferences`, `addresses`, `sessions` (SHA-256 of the token only)                                                                                  |
| Catalogue | `restaurants` (with the untouched source record), `restaurant_hours`, `restaurant_categories`, `dishes`, `dish_ingredients`, `dish_allergens` (declared or inferred)                                               |
| Ordering  | `carts` (version and per-order limits), `cart_items` (with who added each line), `group_orders`, `group_members`, `order_confirmations`, `orders`, `order_items` (price and dish snapshot), `order_status_history` |
| Assistant | `conversations`, `conversation_messages`, `tool_call_logs`                                                                                                                                                         |

Money is stored in whole paise. Every user-owned query filters by `user_id`, and another user's record looks exactly like a missing one.

```mermaid
erDiagram
  users ||--|| user_profiles : has
  users ||--o{ sessions : "signs in with"
  users ||--|| carts : owns
  users ||--o| group_orders : hosts
  group_orders ||--o{ group_members : includes
  carts ||--o{ cart_items : holds
  users ||--o{ cart_items : "added by"
  restaurants ||--o{ dishes : serves
  dishes ||--o{ dish_allergens : declares
  users ||--o{ order_confirmations : previews
  users ||--o{ orders : places
  orders ||--o{ order_items : contains
  orders ||--o{ order_status_history : records
  users ||--o{ conversations : "chats in"
```

## Following a request

1. **Who.** The cookie or bearer token is hashed and looked up in `sessions`. Expired, revoked and unknown tokens all get the same 401.
2. **What.** Zod checks the input strictly. Unknown fields are rejected.
3. **Whose.** The service loads the cart or order by the authenticated user. No route or tool accepts a user id.
4. **Allowed?** The guard checks diet, allergies, budget, hours, availability and distance.
5. **Do it.** Changes to a cart lock its row and raise its version, which voids earlier previews.

An MCP tool call takes the same path. `src/mcp/tools.ts` only describes the tools and calls the services.

## Placing an order

```mermaid
sequenceDiagram
  actor U as User
  participant G as Genie or MCP client
  participant M as /mcp
  participant D as PostgreSQL
  U->>G: Something spicy under ₹300, no peanuts
  G->>M: set_order_limits, search_restaurants, add_to_cart
  M->>D: check diet, allergies, budget, hours, ETA
  G->>M: preview_order
  M->>D: re-check the cart, store hash(id), fingerprint, version, expiry
  M-->>G: exact bill and confirmation id
  G-->>U: preview
  U->>G: Yes
  G->>M: place_order(confirmation id)
  M->>D: lock confirmation and cart, re-check everything
  alt unknown, expired, used, or anything changed
    M-->>G: refused, no order
  else total above ₹2,000 without a second yes
    M-->>G: HIGH_VALUE_CONFIRMATION_REQUIRED
  else valid
    M->>D: create order, mark id used, empty cart (one transaction)
    M-->>G: order id
  end
```

The fingerprint covers dishes, quantities, notes, unit prices, fees, total and address. Two calls with one id queue on a row lock, and the second one finds it used. A unique constraint on the order's confirmation hash backs this up.

## Genie

`src/agent/genie.ts` runs one turn at a time per conversation:

1. A plain yes or no to the preview directly above is handled in code.
2. Limits in the message (budget, time, diet, allergies) are recorded with `set_order_limits` before any engine acts.
3. An engine plans the tool calls:
   - **A language model** (`llm.ts`) when at least one free provider key is set: at most 12 steps and `GENIE_MAX_TOOL_CALLS` calls.
   - **Rules** (`rules.ts`): a deterministic planner for English and Hinglish, used when no key is set or no model could answer before anything changed. It also handles picks like "option 1", where a model adds nothing.
4. Every call goes through `Session.call`, which talks to `/mcp`, applies the gate and records the visible trace.
5. A model's reply is checked before anyone sees it. Prices, times, ratings, dish names and order ids that no tool returned are taken out (`grounding.ts`), the bill is written by code, and a claimed order that does not exist is corrected.

Limits belong to the cart. Changing restaurants keeps all of them, starting over drops only the total and the time, and a new conversation takes over what is there. What a user says about themselves ("I'm allergic to dairy", "I'm vegetarian") also outlives the order: Genie puts it back on the cart until they take it back in so many words.

Conversation state (stage, limits, last options, pending confirmation) lives in PostgreSQL. The confirmation id never reaches the model.

## Language models

```mermaid
flowchart LR
  G[Genie] --> L[llm.ts<br/>plans tool calls]
  L --> P{{LlmProvider}}
  P --> C[chain.ts<br/>order, waits, fallback]
  C --> Q[GroqProvider]
  C --> M[GeminiProvider]
  C --> O[OpenRouterProvider]
  C -.nobody can answer.-> R[Rules engine]
  G -.no key.-> R
```

- **One small interface.** `LlmProvider` in `src/agent/providers/types.ts` has a name, a model and `step(request)`. No vendor SDK is used. All three providers share one HTTP client (`chat-completions.ts`), and each file adds only what differs: its address, its free models and its quirks. Another provider is one more file and a line in `index.ts`.
- **The chain.** `chain.ts` tries providers in order and can switch in the middle of a turn, because the tool results so far are ours. A provider that failed rests: until its stated reset for a quota, up to a minute for an outage, an hour for a bad key, and for good if it turns out to charge.
- **Failures have kinds.** Rate limit, quota, timeout, network, overload, bad key, missing model, too long, refused, malformed answer, not free. Only short ones are retried, once, and a message never waits longer than `GENIE_RATE_LIMIT_WAIT_MS` for a limit.
- **Free models only.** Each provider lists the models it accepts. Anything else is refused at start-up, and a key that turns out to be on a paid plan is no longer used.
- **What is sent.** `toolkit.ts` offers only the tools that make sense at this moment, `brief.ts` shortens their results, and restaurant text is wrapped as untrusted. Names, emails, saved addresses and confirmation ids are left out.

[MODEL_BENCHMARK.md](MODEL_BENCHMARK.md) has the measurements behind the default models and their order.

## Budget

A limit stated for one order (`max_total`) can never be exceeded. The usual budget in the profile is softer: an order above it is allowed only with `confirm_over_budget`, and search hides dearer dishes unless `include_over_budget` is set. Above ₹2,000, `confirm_high_value` is required whatever the budget is, and it covers a smaller budget too.

## Group orders

A host's cart can be shared with a code that works for three hours. `cartOwner` in `src/services/groups.ts` decides whose cart a user acts on, so the same tools and routes work for everyone.

- Each line belongs to the person who added it and is checked against **their** diet and allergies, freshly at preview and at placement.
- Members can change only their own lines. Only the host can see the address and code, change the address, preview and place.
- Other people see that a dish doesn't fit someone, never why.
- Adding, leaving, closing and placing all lock the host's cart, and any change voids an earlier preview.
- The order belongs to the host and records who each dish was for. Placing it ends the group.

## Orders after placement

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED` from the first two.

Each order stores when its next step is due. The simulator claims due orders with `SKIP LOCKED`, and reading an order also applies any overdue steps, so restarts and several instances are safe. `LIFECYCLE_SPEED` compresses time. The web app follows an order over server-sent events.

**ETA** is the slowest dish's preparation time plus travel time. Preparation is not summed because a kitchen cooks in parallel. See `src/domain/geo.ts` for the travel formula.

## When something fails

| Failure                                         | What happens                                                  |
| ----------------------------------------------- | ------------------------------------------------------------- |
| A provider is out of quota, down or too slow    | The next provider with a key continues the turn               |
| No provider can answer, and nothing was changed | The rules engine answers the turn                             |
| None can answer after something was changed     | Genie shows the real cart and says it stopped                 |
| A tool call fails or times out                  | The error goes back to the engine; it is not repeated blindly |
| The server restarts during a delivery           | Overdue steps are applied on the next read or simulator pass  |
| The database is down                            | `/health` returns 503, and requests get a generic error       |

## Deployment and scaling

```mermaid
flowchart LR
  P[Host's HTTPS proxy] --> A[Main process<br/>web, API, Genie, MCP]
  P -.optional.-> M["MCP-only processes<br/>SERVE=mcp"]
  A -.MCP_URL.-> M
  A --> D[(PostgreSQL)]
  M --> D
```

One process is enough for a demonstration. All lasting state is in PostgreSQL, so more copies of either process can be added. Migrations run at start-up under a lock, so copies can start together. Move rate limits to a shared store first.

A new city needs its rows and a centre point in `src/domain/geo.ts`. Payment would sit between confirmation and `place_order`, which is already a single transaction.

## Known trade-offs

- Rate limits are held in memory, so each instance counts separately. More than one instance needs a shared store.
- Genie calls `/mcp` over loopback HTTP. That costs a few milliseconds per call and keeps it on the same path as everyone else.
