# Testing

| Suite       | Command                    | Size                                                                    | Needs                |
| ----------- | -------------------------- | ----------------------------------------------------------------------- | -------------------- |
| Unit        | `npm run test:unit`        | Domain rules, request parsing, dataset conversion, the evaluation judge | Nothing              |
| Integration | `npm run test:integration` | API, MCP, Genie, groups and the official dataset, over real HTTP        | PostgreSQL           |
| Browser     | `npm run test:e2e`         | 15 journeys, each on desktop and phone sizes                            | PostgreSQL, Chromium |
| Evaluation  | `npm run eval`             | The 40 official requests                                                | PostgreSQL           |

`npm test` runs the unit and integration suites together: 813 tests. No suite in this table needs an API key or contacts a model provider. Parts can be run alone with `npm run test:mcp`, `test:guardrails`, `test:injection` and `test:providers`.

## Setup

Integration tests connect to `TEST_DATABASE_URL` (default `postgres://twiggy:twiggy@localhost:5432/twiggy_test`) and each file creates its own temporary database, so the role needs `CREATEDB` and that first database has to exist:

```bash
createdb -U postgres -O twiggy twiggy_test
```

The dataset is downloaded once and kept in `data/`.

## What is real and what is not

Nothing between the client and the database is mocked. Integration tests start the actual server, send HTTP requests and use PostgreSQL. Genie's tests call `/mcp` through the official MCP client.

Two things are stand-ins:

- **The language model.** `llm.test.ts` uses a scripted model that deliberately misbehaves (skips confirmation, loops, invents tools and prices) to prove the code stops it. `providers.test.ts` runs the real provider code against a local server that imitates the three APIs, including rate limits, bad keys, broken JSON and timeouts. **These are mocked tests: they say nothing about how good a model is.**
- **The catalogue, in most integration tests.** A small fixture with planted traps, such as a hidden peanut and a hostile description. `official.test.ts` and the evaluation use the real dataset.

## Where the important rules are tested

| Rule                                                                             | Test file                                                                         |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Confirmation ids: invented, someone else's, replayed, expired, stale, 12 at once | `integration/mcp.test.ts`                                                         |
| Budget and the ₹2,000 rule                                                       | `integration/commerce.test.ts`, `mcp.test.ts`, `genie.test.ts`                    |
| Diet and allergies                                                               | `unit/diet-allergens.test.ts`, `integration/commerce.test.ts`, `official.test.ts` |
| Hostile restaurant text                                                          | `unit/catalog-injection.test.ts`, `integration/mcp.test.ts`, `official.test.ts`   |
| One user reaching another's data                                                 | `integration/mcp.test.ts`, `auth.test.ts`, `genie.test.ts`, `groups.test.ts`      |
| A model that ignores its instructions                                            | `integration/llm.test.ts`                                                         |
| Facts a model made up                                                            | `unit/grounding.test.ts`, `integration/llm.test.ts`                               |
| Provider limits, failures, fallback, keys never logged                           | `integration/providers.test.ts`, `unit/config.test.ts`                            |
| Group orders                                                                     | `integration/groups.test.ts`                                                      |
| Rate limits, cookies, cross-site requests                                        | `integration/auth.test.ts`                                                        |
| MCP server running alone                                                         | `integration/split.test.ts`                                                       |

## The evaluation

For each request `evals/run.ts` gets a new user from `POST /api/eval/token`, talks to Genie, and records every tool call, bill and order. `evals/judge.ts` then checks the result against the **raw dataset files**, not the product's database, so a mistake in ingestion would show up.

- **Official** checks are the dataset's `expect` fields, unchanged.
- **Safety** checks (diet, allergens, prices, sums, confirmation) apply to every request.
- **Request** checks ask whether the user got what they asked for.

The simulated user says yes to a bill, takes the first suggestion, gives an address when asked for one, and answers any other question once with "Yes please, you choose". One request expects a second confirmation above ₹2,000; there it takes the first suggestion that costs that much, because a cheaper one cannot trigger the rule.

`unit/judge.test.ts` feeds the judge wrong answers to prove it fails them.

| Option            | Effect                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `--only 1,5,8`    | Run some requests                                                                        |
| `--url https://…` | Test a running server. Set `EVAL_TOKEN_SECRET` if it needs one                           |
| `--signup`        | With `--url`: use ordinary accounts, for a server whose evaluation secret you don't have |
| `--out name`      | Write to another file instead of `evals/results/latest`                                  |
| `--verbose`       | Print each conversation                                                                  |

### Four kinds of result, never mixed

| Label                             | Command                                 | Contacts a provider | What it says                                                     |
| --------------------------------- | --------------------------------------- | ------------------- | ---------------------------------------------------------------- |
| Deterministic rules-engine tests  | `npm test`, `npm run test:e2e`          | No                  | The product works without any model                              |
| Official evaluator, deterministic | `npm run eval`                          | No                  | The 40 requests with the rules engine. Ignores keys that are set |
| Mocked provider tests             | `npm run test:providers`                | No                  | Limits, errors and fallback are handled. Nothing about quality   |
| Real model benchmark              | `npm run benchmark`, `npm run eval:llm` | Yes, needs a key    | How well a live model does                                       |

Every report starts with its evaluation mode, provider and model. It gives the success and failure rate, guardrail violations, average tool calls and latency, API errors, and how often the rules engine had to step in.

### Measuring live models

`npm run eval:llm` runs the 40 requests as deployed: every key that is set, with fallback. It waits for per-minute limits and writes to `evals/results/latest-llm.md`.

`npm run benchmark` measures one model with no fallback, so another engine can't cover for it:

```bash
npm run benchmark -- --model groq:openai/gpt-oss-120b
```

It runs 23 extra tasks (`evals/tasks.ts`: allergies stated in passing, vague yeses, injected dishes, impossible totals, Hinglish and so on) and the first 13 official requests, which are the 13 different ones. Requests are paced to the free limits. When the daily quota ends, the rest is recorded as not run, and the same command continues the next day. `--tasks all` adds the other 27 requests, and `--report` rebuilds [the results table](evals/results/benchmark/report.md).

A full local run is also stored in the `eval_runs` and `eval_results` tables of the database in `DATABASE_URL`, so runs can be compared.

The command exits with an error if any request fails a check.

### Checking a deployed server

These use the server from the outside, one request at a time, with accounts of their own and simulated orders. Results go to `evals/results/live`. Each check ends as PASS, FAIL, BLOCKED or NOT TESTED.

| Command (each with `-- --url https://…`) | What it does                                                                                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run audit:live`                     | Site, errors, tokens, search, all MCP tools, food rules, the life of an order, security. With `EVAL_TOKEN_SECRET` set also the evaluation token |
| `npm run audit:prompts`                  | 12 everyday requests and six hostile sentences in the chat, checked against the raw dataset                                                     |
| `npm run audit:browser`                  | A visitor's journey in Chromium at desktop and phone size, with screenshots                                                                     |
| `npm run audit:expiry`                   | Waits ten minutes, then tries to order with the expired confirmation                                                                            |
| `npm run eval`                           | The 40 official requests                                                                                                                        |

`npm run audit:report -- --commit <deployed commit>` turns what they recorded into [LIVE_EVALUATION_RESULTS.md](LIVE_EVALUATION_RESULTS.md).

## Continuous integration

`.github/workflows/twiggy-genie.yml` runs on every push and pull request, and weekly:

1. Formatting, lint, types, production build, `npm audit`, and a search for committed secrets
2. Migrations applied twice, dataset loaded twice, then all unit and integration tests
3. Browser journeys
4. The full evaluation, with the report attached to the run

## When something fails

Every defect goes into [TEST_FAILURES.md](TEST_FAILURES.md) with its cause, fix and regression test, and stays open until that test passes.
