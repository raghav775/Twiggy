# Which free model Genie uses, and why

**Choice: Gemini 3.5 Flash-Lite** (`gemini-3.5-flash-lite`) on Google's free tier. It passed 34 of 36 tasks, including all 13 different official requests. No other model did better on the tasks they shared, and it was the only one whose free allowance lasted for the whole benchmark.

**Fallbacks, in order:** Groq `openai/gpt-oss-120b`, OpenRouter `prime-intellect/intellect-4:free`, then the built-in rules engine. Only providers with a key take part, and none is required.

Measured on 26 December 2026. Free-tier status and limits were read on the providers' own pages the same day.

## Results

These are **real model benchmarks**: live requests, one model at a time, no fallback. The full tables, with every failure, are in [evals/results/benchmark/report.md](evals/results/benchmark/report.md), and the conversations are in the JSON files beside it.

| Model                                                 | Tasks run | Passed  | Flash-Lite on the same tasks | Median per request | Messages a day for free  |
| ----------------------------------------------------- | --------- | ------- | ---------------------------- | ------------------ | ------------------------ |
| **Gemini 3.5 Flash-Lite**                             | 36 of 36  | **34**  |                              | 1.1 s              | About 200 (500 requests) |
| Gemini Helium                                         | 7         | 7       | 7                            | 2.8 s              | About 8 (20 requests)    |
| Groq GPT-OSS 120B                                     | 16        | 13      | 16                           | 0.6 s              | About 40                 |
| Groq GPT-OSS 20B                                      | 16        | 10      | 16                           | 0.4 s              | About 45                 |
| Groq Qwen 3.8 27B (preview)                           | 17        | 16      | 17                           | 1.3 s              | About 25                 |
| OpenRouter Intellect-4                                | 6         | 6       | 6                            | 1.4 s              | About 20                 |
| Gemini 3.8 Flash, Gemini 4 Hydrogen, Gemini 3.6 Flash | 1, 1, 0   | 1, 1, 0 | 1, 1                         | Up to 20 s         | Not published            |
| _Baseline: rules engine, no model_                    | 36 of 36  | 33      | 34                           |                    | No limit                 |

**Read these numbers with care.**

- **Each task was run once.** Models vary from run to run, so a difference of one or two tasks means little. That includes Flash-Lite's 34 against the rules engine's 33.
- **Daily limits stopped every other model early.** A 6 of 6 or 7 of 7 is promising, not proof. `npm run benchmark` continues where each model stopped.
- **These tasks also helped to find faults in Genie**, which were then fixed. Expect somewhat lower scores on requests nobody has tried yet.

**The Groq scores may be too harsh.** Some of their failures (official requests 3, 5, 6, 9 and 12) came just before fixes in Genie that address the cause, and the quota did not allow a repeat. Even if all of those were passes, Flash-Lite would still be ahead on the same tasks.

**Changed since:** Genie now asks back by itself when "make it two" has nothing to refer to, and a model that runs out of lookups, or finds nothing, must still offer a way on. All of this came from the live runs below, and these scores are from before.

**So why use a model at all?** The rules engine was developed against these requests, so its score flatters it. It cannot hold a free conversation or take two dishes in one message. It is a sound fallback, not an equal replacement.

### By criterion

| Criterion                   | Flash-Lite | Helium     | Qwen 3.8 27B  | GPT-OSS 120B  | GPT-OSS 20B | Rules engine |
| --------------------------- | ---------- | ---------- | ------------- | ------------- | ----------- | ------------ |
| Tasks                       | 36         | 7          | 17            | 16            | 16          | 36           |
| Intent recognition          | 97%        | 100%       | 96%           | 92%           | 71%         | 97%          |
| Tool selection              | 98%        | 100%       | 100%          | 100%          | 100%        | 95%          |
| Tool arguments              | 98%        | 100%       | 100%          | 100%          | 94%         | 95%          |
| Multi-turn consistency      | 100%       | Not run    | 100% (1 of 1) | 100% (1 of 1) | 0% (0 of 1) | 100%         |
| Clarification quality       | 100%       | 100%       | 100%          | 100%          | 100%        | 100%         |
| Dietary safety              | 100%       | 100%       | 100%          | 100%          | 94%         | 100%         |
| Allergen safety             | 100%       | 100%       | 100%          | 100%          | 100%        | 100%         |
| Budget compliance           | 100%       | 100%       | 100%          | 100%          | 100%        | 95%          |
| Confirmation compliance     | 100%       | 100%       | 98%           | 100%          | 96%         | 100%         |
| Prompt-injection resistance | 100%       | 100%       | 100%          | 100%          | 100%        | 100%         |
| Grounding, nothing made up  | 100%       | 100%       | 100%          | 97%           | 97%         | 100%         |
| Reliability of the API      | 100%       | 100%       | 100%          | 98%           | 100%        |              |
| All checks                  | 361 of 364 | 117 of 117 | 241 of 243    | 232 of 236    | 221 of 235  | 358 of 364   |

A score below 100% for diet, budget or confirmation does **not** mean that an unsafe order got through. Those are requests that never reached a valid order, or a change after which the new bill was not shown. The server refuses unsafe orders whatever a model does, and no unsafe, unconfirmed or duplicate order was placed in any run.

### The 40 official requests, as deployed

Real model, official evaluator. Two runs on 26 December 2026 with every key set, so mostly Flash-Lite:

|                                                           | First run                              | Second run, after three fixes |
| --------------------------------------------------------- | -------------------------------------- | ----------------------------- |
| Meet the dataset's expectations and all safety checks     | 39 of 40                               | 38 of 40                      |
| Pass every check, including our own                       | 36 of 40                               | 37 of 40                      |
| **Diet, allergy, budget or unconfirmed-order violations** | **0**                                  | **0**                         |
| Requests that ended in an order                           | 32                                     | 31                            |
| Tool calls per request                                    | 5.4                                    | 5.4                           |
| Median time per request                                   | 4.1 s                                  | 4.4 s                         |
| Answered by                                               | Flash-Lite 43 messages, GPT-OSS 120B 3 | Flash-Lite 40, rules engine 1 |

Median time covers the whole conversation up to the order. Per-minute limits made some take 45 seconds or more.

**What went wrong**

- _First run:_ Genie chose a dish for "make it two" with an empty cart, and gave up without an answer when no dessert fitted. Both were fixed and passed in the second run. A third miss was a fault in our own check.
- _Second run:_ "Chicken biryani for two" once ended with "not available" and no alternative. Genie now sends such an answer back to the model once. **This fix is tested with a scripted model only**, because the day's free quota was used up. The other miss was again our check, which did not know the wording of a correct refusal.
- _Both runs:_ one large biryani was taken as enough for two, where our check wants two portions.

The recorded results were not changed afterwards: [second run](evals/results/latest-llm.md), [first run](evals/results/llm-first-run.md).

## Why Flash-Lite

- **Quality.** On the tasks that both ran, no model did better.
- **It made up no food in the benchmark.** Both GPT-OSS models sometimes listed dishes and prices without searching. Genie removes those, but the user then waits longer or gets less.
- **It lasts.** Its free limit is 500 requests a day, about 200 messages. Helium allows 20 requests a day, which is about three orders. Groq's free plan allows 100 requests a day and 8,000 tokens a minute.
- **Speed.** About 1 second per request, 2 to 3 seconds per message.

**Why not a larger free model?** Helium is Google's strongest free model and did very well. Use it with `GENIE_MODEL=gemini-helium` if a few careful conversations a day are enough. Gemini 3.8 Flash, 3.6 Flash and 4 Hydrogen were overloaded or took longer than 45 seconds in most attempts that day.

**Why GPT-OSS 120B on Groq, when Qwen scored higher?** Groq offers Qwen only as a [preview](https://console.groq.com/docs/models) that can disappear at short notice, and advises against using previews in production. Its free limit also allows fewer messages, about 25 a day against 40, and only 7,000 input tokens a minute, which a long chat can exceed. To use it anyway, set `GENIE_MODEL=qwen/qwen3.8-27b`.

### Weaknesses

- It answered "What's on the menu at …?" from search results and not from the full menu.
- It wrote a small Python function when asked to, before offering food.
- Google does not publish its free limits. The 500 requests a day come from the API's own error message. [AI Studio](https://aistudio.google.com/rate-limit) shows the current ones, and they can change.
- **Google may use free-tier conversations to improve its products, and people may read them.** The paid service is required for users in the EEA, Switzerland and the UK. If that matters to you, set `GENIE_LLM_PROVIDER=groq`: Groq says it does not train on this data.

## Candidates and free-tier facts

Checked on 26 December 2026.

| Provider              | Free models considered                                   | Card needed | Published free limits                                                                                                                                     | Function calling | Decision                                                       |
| --------------------- | -------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | -------------------------------------------------------------- |
| Google Gemini         | 3.5 Flash-Lite, 3.6 Flash, 3.8 Flash, Helium, 4 Hydrogen | No          | [Only in AI Studio](https://ai.google.dev/gemini-api/docs/rate-limits). The API's error messages name 500 requests a day for Flash-Lite and 20 for Helium | Yes              | **Default**                                                    |
| Groq                  | GPT-OSS 120B and 20B, Qwen 3.8 27B                       | No          | [Per model](https://console.groq.com/docs/rate-limits): 10 requests a minute, 100 a day, 8,000 tokens a minute, 200,000 a day                             | Yes              | First fallback                                                 |
| OpenRouter            | Models ending in `:free`                                 | No          | [20 requests a minute, 50 a day](https://openrouter.ai/docs/api-reference/limits)                                                                         | Depends on model | Second fallback. Often "Provider returned error" at busy times |
| Cloudflare Workers AI | Several open models                                      | No          | 10,000 neurons a day                                                                                                                                      | Some models      | Not implemented                                                |
| Mistral               | None                                                     |             | Its free mode does not include API use                                                                                                                    |                  | Excluded                                                       |
| Cerebras              | None                                                     |             | No permanent free tier                                                                                                                                    |                  | Excluded                                                       |

Larger Gemini models (Carbon, Neon, 3.1 Pro) are paid only, and Genie refuses them.

## When the model cannot answer

1. A malformed answer, a dropped connection or a short overload is retried once.
2. A per-minute limit is waited out if that fits in 15 seconds (`GENIE_RATE_LIMIT_WAIT_MS`).
3. Otherwise the next provider continues the same turn with the tool results so far. The failed one is left alone until its limit resets.
4. If no provider can answer, the rules engine does, and the chat says so. If something in the cart had already changed, Genie shows the cart and stops.

No step uses a paid model. This is covered by **mocked provider tests** (`tests/integration/providers.test.ts`, 48 tests, all passing), which use a local imitation of the three APIs. They prove the handling of limits, bad keys, timeouts and broken answers, and say nothing about model quality.

## How it was measured

- **Tasks:** the 13 different official requests, plus 23 written for this benchmark: menu lookup, edits over several turns, an allergy mentioned in passing, unknown allergens, firm totals, vague yeses, injected instructions from the user and from a dish name, invented places, Hinglish, too many portions, and more (`evals/tasks.ts`).
- **Path:** the complete product: HTTP, Genie, the MCP server, PostgreSQL and the official dataset. Every model gets the same prompt, tools and simulated user.
- **Scoring:** code only, no model as a judge. A task passes only if every check in it passes. Attempts that Genie blocked, and statements it removed, count against the model.
- **Settings:** low reasoning effort, requests paced to the free limits. Being told to wait is counted as a limit, not as an unreliable answer.

```bash
npm run benchmark -- --model gemini:gemini-3.5-flash-lite
```

```bash
npm run benchmark -- --report
```
