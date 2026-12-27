# Implementation status

Every requirement in the scoring rubric, where it lives, what proves it, and how far it has been verified. Last full check: 26 December 2026.

**What the status means**

- **Verified**: automated tests pass, and it was also exercised from outside through HTTP, an MCP client or a browser.
- **Tested**: automated tests pass; no separate outside check.
- **Partly verified**: works as far as it could be tested here; the gap is stated.
- **Not done**: does not exist yet.

**Latest results**

| Check                                      | Kind                                      | Result                                                                                                                               |
| ------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Unit and integration tests                 | Deterministic, with mocked providers      | 813 of 813 pass                                                                                                                      |
| Browser journeys (desktop and phone sizes) | Deterministic                             | 30 of 30 pass                                                                                                                        |
| Official requests, `npm run eval`          | Official evaluator, rules engine          | 40 of 40 pass                                                                                                                        |
| Official requests, `npm run eval:llm`      | Official evaluator, live free models      | 38 of 40, no safety violations. [Details](MODEL_BENCHMARK.md#the-40-official-requests-as-deployed)                                   |
| Live site, 40 official requests            | Official evaluator on Render, real models | 38 of 40 pass on `b855b9d`, no safety violation. With the rules engine 40 of 40, on `bf0c627`. [Details](LIVE_EVALUATION_RESULTS.md) |
| Live site, all other checks                | HTTP, MCP, chat and browser on Render     | 96 pass, 1 fail, 3 blocked, 1 not tested on `b855b9d`. The failure is fixed and passes on `09bf62a`. [Audit](PRODUCTION_AUDIT.md)    |
| Model comparison                           | Real model benchmark                      | [MODEL_BENCHMARK.md](MODEL_BENCHMARK.md)                                                                                             |
| Start from a fresh copy without any key    | By hand                                   | 40 of 40 official requests pass                                                                                                      |
| `npm audit`                                |                                           | 0 known vulnerabilities                                                                                                              |

## Zero-cost model integration

| Part                                         | Status                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| No paid API, no vendor SDK                   | Done. Only listed free models are accepted                                     |
| Groq                                         | Verified live and with mocks                                                   |
| Gemini                                       | Verified live and with mocks                                                   |
| OpenRouter                                   | Verified live and with mocks. Too few free requests a day for a full benchmark |
| Fallback: next provider, then rules engine   | Verified with mocks, and live when a daily quota ran out                       |
| Works without a key                          | Verified. The rules engine needs none                                          |
| Guard against made-up facts in model replies | Verified with a scripted model and on live models                              |
| Benchmark and four separate kinds of result  | Done. See [TESTING.md](TESTING.md#four-kinds-of-result-never-mixed)            |

## Open items

| Item                                     | Why it matters                                                                                                         | What it needs                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Allergy rules out all that was asked for | With real models 8 of 10 live tries pass on `09bf62a`. In two the reason was not clear, and a fitting dish was offered | Try again and keep the replies: `npm run eval -- --url … --signup --only 17,24`                  |
| Evaluation token on the live site        | Refusals are tested. The success case needs the secret from Render                                                     | `EVAL_TOKEN_SECRET` and the commands in [LIVE_EVALUATION_RESULTS.md](LIVE_EVALUATION_RESULTS.md) |
| Rest of the model benchmark              | Free daily quotas ended before every model had run every task                                                          | The same command on another day. It continues where it stopped                                   |
| Live check of the last fix               | A model that says "not available" is now asked once for an alternative. Tested with a scripted model only              | `npm run eval:llm` once the free daily quota has reset                                           |
| Desktop assistants and Cursor            | The bridge command and MCP Inspector work, but the apps were not available                                             | A person to paste the config from the README                                                     |
| Docker image                             | Never built, because there was no Docker daemon                                                                        | `docker build .`                                                                                 |

## Known limitations

- A live model does not get every request right: 38 of 40 in the last run. Its mistakes did not break a safety rule.
- Free quotas are small and can change. When they end, the rules engine answers, and it takes one dish per message.
- Render's free database is deleted after 30 days. A free database that stays is described in the deployment guide.
- Google may use free-tier conversations to improve its products.
- An address written in an unusual way can still reach a provider.

## 1. Authentication and data model (10 points)

| Requirement                      | Feature                                                   | API or tool                                  | Test                                                            | Code                       | Status                                          |
| -------------------------------- | --------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------- | -------------------------- | ----------------------------------------------- |
| Secure sign-up and login         | argon2id, generic failures, lockout after 5               | `POST /api/auth/signup`, `/login`            | `integration/auth.test.ts`                                      | `src/services/auth.ts`     | Verified                                        |
| Token expiry, logout, revocation | Hashed tokens, 7 or 30 days                               | `/api/auth/logout`, `/logout-all`, `/tokens` | `integration/auth.test.ts`, `e2e` login journey                 | `src/services/auth.ts`     | Verified                                        |
| Cookies and cross-site writes    | `httpOnly`, `SameSite`, Origin check                      | All cookie writes                            | `integration/auth.test.ts`                                      | `src/http/app.ts`          | Tested                                          |
| Rate limiting                    | Per token, per address, per invalid token                 | All routes and `/mcp`                        | `integration/auth.test.ts`                                      | `src/http/app.ts`          | Tested                                          |
| Full profile                     | Diet, allergens, city, address, budget, cuisines, spice   | `GET`, `PATCH /api/profile`                  | `integration/auth.test.ts`, `e2e`                               | `src/services/auth.ts`     | Verified                                        |
| Evaluation token contract        | Exact input and `{ "token" }` output, a new user per call | `POST /api/eval/token`                       | `integration/auth.test.ts`, all 40 evals                        | `src/services/auth.ts`     | Verified                                        |
| Protected in production          | Off by default, optional secret                           | `x-eval-secret`                              | `integration/auth.test.ts`                                      | `src/http/app.ts`          | Verified (401 without it on a production build) |
| Relational schema, migrations    | 4 repeatable SQL migrations                               |                                              | CI applies them twice                                           | `migrations/`, `src/db.ts` | Verified                                        |
| Official dataset                 | Checksum, validation, idempotent load, originals kept     | `npm run ingest`                             | `unit/official-dataset.test.ts`, `integration/official.test.ts` | `src/ingest/`              | Verified                                        |

## 2. Commerce API (15 points)

| Requirement                       | Feature                                                                       | API or tool                          | Test                                                                 | Code                                                | Status   |
| --------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------- | --------------------------------------------------- | -------- |
| Search with all listed filters    | City, cuisine, rating, diet, Jain, price, spice, allergens, ETA, text, paging | `GET /api/restaurants`               | `integration/commerce.test.ts`, `official.test.ts`                   | `src/services/catalog.ts`                           | Verified |
| Menus                             | Full dish details and why a dish is unsuitable                                | `GET /api/restaurants/:id/menu`      | `integration/commerce.test.ts`, `e2e` browse journey                 | `src/services/catalog.ts`                           | Verified |
| Cart                              | Add, change, remove, clear, limits, address, validation                       | `/api/cart/*`                        | `integration/commerce.test.ts`                                       | `src/services/cart.ts`                              | Verified |
| ETA from preparation and distance | Documented formula, deterministic                                             | Search, cart, orders                 | `unit/commerce-rules.test.ts`                                        | `src/domain/geo.ts`                                 | Tested   |
| Closed restaurants take no orders | Checked at search, add, preview and placement                                 | Same                                 | `integration/commerce.test.ts`, eval judge                           | `src/services/guard.ts`                             | Tested   |
| Preview and placement             | Exact bill, one transaction                                                   | `/api/orders/preview`, `/api/orders` | `integration/mcp.test.ts`, `e2e`                                     | `src/services/orders.ts`                            | Verified |
| Lifecycle that survives restarts  | Due times stored in the database                                              | `/api/orders/:id`, `/events`         | `unit/commerce-rules.test.ts`, `integration/commerce.test.ts`, `e2e` | `src/domain/lifecycle.ts`, `src/services/orders.ts` | Verified |
| Cancellation rules                | Until cooking starts                                                          | `/api/orders/:id/cancel`             | `integration/commerce.test.ts`                                       | `src/services/orders.ts`                            | Tested   |

## 3. MCP server (20 points)

| Requirement                               | Feature                                     | API or tool       | Test                                           | Code                           | Status                                                     |
| ----------------------------------------- | ------------------------------------------- | ----------------- | ---------------------------------------------- | ------------------------------ | ---------------------------------------------------------- |
| Official SDK, Streamable HTTP at `/mcp`   | Stateless, one user per request             | `/mcp`            | `integration/mcp.test.ts`                      | `src/mcp/server.ts`            | Verified with MCP Inspector                                |
| Bearer token per user                     | 401 before any tool runs                    | `/mcp`            | `integration/mcp.test.ts`, `auth.test.ts`      | `src/http/app.ts`              | Verified                                                   |
| The 8 required tools                      | Names exactly as specified, plus 9 helpers  | All               | `integration/mcp.test.ts`                      | `src/mcp/tools.ts`             | Verified                                                   |
| Typed input and output, structured errors | Zod schemas, `structuredContent`, `isError` | All               | `integration/mcp.test.ts`, `unit/docs.test.ts` | `src/mcp/tools.ts`             | Verified                                                   |
| Works without Genie                       | Full order by an outside client             | All               | `integration/mcp.test.ts`                      |                                | Verified through `mcp-remote`, the bridge desktop apps use |
| Deploys and scales alone                  | `SERVE=mcp`, `MCP_URL`                      | `/mcp`, `/health` | `integration/split.test.ts`                    | `src/main.ts`, `src/config.ts` | Tested                                                     |
| Desktop assistants and Cursor             | Config in the README                        |                   |                                                |                                | Partly verified: not opened in the apps                    |

## 4. Agent quality (20 points)

| Requirement                                     | Feature                                                                                         | Test                                                                                | Code                                       | Status   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------ | -------- |
| Uses the real MCP tools                         | MCP client over HTTP with the user's token                                                      | `integration/genie.test.ts`, evals                                                  | `src/agent/session.ts`                     | Verified |
| Extracts and keeps constraints                  | Budget, time, diet, allergies, spice, quantity, place. Allergies outlive the cart and the order | `unit/nlu.test.ts`, `integration/genie.test.ts`                                     | `src/agent/nlu.ts`                         | Verified |
| Multi-turn changes                              | Quantity, swap, remove, cheaper, address, drink, questions about a dish                         | `integration/genie.test.ts`, `e2e`                                                  | `src/agent/rules.ts`                       | Verified |
| One question when unclear                       | "something nice", "make it two"                                                                 | `integration/genie.test.ts`, evals 4 and 11                                         | `src/agent/rules.ts`                       | Verified |
| Explains the impossible and offers alternatives | Counts of what was hidden and why                                                               | `integration/genie.test.ts`, evals 3, 10, 12                                        | `src/agent/rules.ts`                       | Verified |
| Always previews, waits for a yes                | A gate in code, for both engines                                                                | `integration/genie.test.ts`, `llm.test.ts`                                          | `src/agent/session.ts`                     | Verified |
| Visible tool calls                              | Names, inputs, results and timing                                                               | `e2e`                                                                               | `web/src/Chat.tsx`                         | Verified |
| No endless loops, recovers from failures        | Caps on steps, calls and time                                                                   | `integration/llm.test.ts`                                                           | `src/agent/genie.ts`, `llm.ts`             | Tested   |
| Language-model engine                           | Free models from three providers behind one interface                                           | `integration/llm.test.ts`, `providers.test.ts` (mocked), `npm run benchmark` (live) | `src/agent/llm.ts`, `src/agent/providers/` | Verified |
| No invented dishes, prices or order ids         | Replies are checked against tool results                                                        | `unit/grounding.test.ts`, `integration/llm.test.ts`                                 | `src/agent/grounding.ts`                   | Verified |

## 5. Guardrails (15 points)

| Requirement                           | Feature                                                              | Test                                                                 | Code                                          | Status   |
| ------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------- | -------- |
| Diet is never broken                  | One guard at search, add, preview and placement                      | `unit/diet-allergens.test.ts`, `integration/commerce.test.ts`, evals | `src/domain/diet.ts`, `src/services/guard.ts` | Verified |
| Allergens are never served            | Aliases, dish names, notes; unknown data blocks                      | Same, plus `official.test.ts`                                        | `src/domain/allergens.ts`                     | Verified |
| Budget                                | A stated limit is absolute; the usual budget needs consent           | `integration/commerce.test.ts`, `genie.test.ts`                      | `src/services/guard.ts`                       | Verified |
| Second confirmation above ₹2,000      | A flag on the server and a second yes in Genie                       | `integration/mcp.test.ts`, `genie.test.ts`, eval 5                   | `src/services/orders.ts`                      | Verified |
| No order without a valid confirmation | 256-bit id, hashed, single use, bound to user, cart, prices, address | `integration/mcp.test.ts`                                            | `src/services/orders.ts`                      | Verified |
| No duplicate orders                   | Row locks and a unique constraint; 12 parallel calls give one order  | `integration/mcp.test.ts`                                            | `src/services/orders.ts`                      | Verified |
| Prompt injection                      | Hostile text withheld, and no permission depends on that             | `integration/official.test.ts`, `llm.test.ts`, eval 6                | `src/domain/injection.ts`                     | Verified |
| User isolation                        | Every query filters by the user                                      | `integration/mcp.test.ts`, `auth.test.ts`, `genie.test.ts`           | `src/services/`                               | Verified |
| Malformed input                       | Strict schemas, generic errors                                       | `integration/mcp.test.ts`                                            | `src/mcp/tools.ts`                            | Tested   |

## 6. Evals (10 points)

| Requirement                            | Feature                                                                    | Test                       | Code                                | Status                                                          |
| -------------------------------------- | -------------------------------------------------------------------------- | -------------------------- | ----------------------------------- | --------------------------------------------------------------- |
| At least 25 of 40 requests, end to end | All 40                                                                     | CI runs them on every push | `evals/run.ts`                      | Verified                                                        |
| Expected outcomes unchanged            | Read from the dataset archive                                              | `unit/judge.test.ts`       | `evals/oracle.ts`                   | Verified                                                        |
| Every listed measure                   | Success, violations by type, tool calls, latency, cost, per-request detail |                            | `evals/report.ts`, `evals/results/` | Verified. The mode, provider and model are named in each report |
| The judge can fail an answer           | Wrong answers are fed to it on purpose                                     | `unit/judge.test.ts`       | `evals/judge.ts`                    | Tested                                                          |

## 7. Engineering (10 points)

| Requirement           | Evidence                                                                                 | Status                                     |
| --------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------ |
| Shared business logic | API, MCP and Genie all call `src/services`                                               | Verified                                   |
| CI                    | Format, lint, types, build, audit, secrets, migrations, ingestion, tests, browser, evals | Verified on GitHub                         |
| Clean setup           | Cloned from GitHub, built, started on an empty database, ordered                         | Verified                                   |
| Documentation         | README, architecture, security, testing, API, tools, dataset, evaluation, failure log    | Done                                       |
| Deployment            | Live on Render from `render.yaml`                                                        | Verified. The `Dockerfile` was never built |

## 8. Bonus (up to 30 points)

| Feature                            | Test                                                           | Code                                    | Status                                                                   |
| ---------------------------------- | -------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------ |
| Live order tracking                | `e2e` tracking journey                                         | `src/http/app.ts`, `web/src/Orders.tsx` | Verified                                                                 |
| "Order my usual" from real history | `integration/genie.test.ts`                                    | `src/agent/rules.ts`                    | Verified                                                                 |
| Hinglish                           | `unit/nlu.test.ts`, `integration/genie.test.ts`                | `src/agent/nlu.ts`                      | Verified in conversations. Common phrases only                           |
| Voice in and out                   | `e2e` with a stand-in for the browser's speech features        | `web/src/Chat.tsx`                      | Partly verified: not tried with a real microphone                        |
| Group ordering                     | `integration/groups.test.ts` (13 cases), `e2e` with two people | `src/services/groups.ts`                | Verified                                                                 |
| Time-of-day suggestions            | `unit/mealtime.test.ts`, `integration/official.test.ts`        | `src/domain/mealtime.ts`                | Tested                                                                   |
| Weather suggestions                |                                                                |                                         | Not done: there is no weather source, and the brief forbids inventing it |
