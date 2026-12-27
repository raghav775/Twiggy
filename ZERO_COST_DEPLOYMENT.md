# Running Twiggy Genie for ₹0

Everything here works without a payment method, a paid API or a model download. The limits below were read from the providers' own pages on **26 December 2026**. Free tiers change, run out during the day and can end, so none of this is unlimited or guaranteed to stay free.

## Without any key

Leave every key empty. Genie then uses its built-in rules engine: the same tools, the same checks, no outside service. Search, cart, orders, tracking, group orders and the MCP server never need a key at all.

```bash
npm ci && npm run ingest && npm run build && npm start
```

## All 40 official requests, deterministic

```bash
npm run eval
```

This starts its own server on its own temporary database, ignores any key you have set, and contacts no provider. The report says "deterministic rules engine". See [TESTING.md](TESTING.md).

## Add a free language model

You need **one** key. More keys only add fallbacks. The Gemini key gives the model that did best in our tests.

| Variable             | Where to get it                                                    | Free allowance                                                                                                                                                                                                                                                              | Card needed |
| -------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `GEMINI_API_KEY`     | [aistudio.google.com/apikey](https://aistudio.google.com/apikey)   | Per project and model. On 26 December 2026 the API named 500 requests a day for Flash-Lite and 20 for Helium. Google does not publish these; see yours in [AI Studio](https://aistudio.google.com/rate-limit) ([source](https://ai.google.dev/gemini-api/docs/rate-limits)) | No          |
| `GROQ_API_KEY`       | [console.groq.com/keys](https://console.groq.com/keys)             | Per model and organisation: 10 requests a minute, 100 a day, 8,000 tokens a minute, 200,000 a day ([source](https://console.groq.com/docs/rate-limits))                                                                                                                     | No          |
| `OPENROUTER_API_KEY` | [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys) | 20 requests a minute and 50 a day on `:free` models ([source](https://openrouter.ai/docs/api-reference/limits))                                                                                                                                                             | No          |

Put the key in the environment, never in a file that is committed:

```bash
export GEMINI_API_KEY=your-key
```

```bash
npm start
```

Nothing else has to be set. `GET /api/genie` (signed in) says which model answers next, and the chat page shows it under the message box. [MODEL_BENCHMARK.md](MODEL_BENCHMARK.md) explains the default models and their order.

### Choosing for yourself

| Setting                         | Effect                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `GENIE_LLM_PROVIDER=auto`       | Default. Every provider that has a key, best tested first, then the rules engine            |
| `GENIE_LLM_PROVIDER=groq`       | That provider first, then the others that have a key, then the rules engine                 |
| `GENIE_LLM_PROVIDER=rules`      | Rules engine only, even if keys are set                                                     |
| `GENIE_MODEL=gemini-helium`     | That model first. A model that is not on a free tier is refused, with a warning in the log  |
| `GENIE_RATE_LIMIT_WAIT_MS`      | How long one message may wait for a per-minute limit before the rules engine answers        |
| `GENIE_MODEL_MESSAGES_PER_HOUR` | Messages an hour one user may send to a model, 60 by default. Then the rules engine answers |

### A second provider

Set a second key. When the first provider is out of quota, overloaded or down, Genie asks the second and leaves the first alone until its limit resets. If nobody can answer, the rules engine does. The cart, orders and MCP server are not affected.

## How accidental charges are prevented

Genie cannot buy anything. It also stops using an account that would be charged, wherever the provider lets it see that:

- Only the free models listed in the code are accepted, whatever `GENIE_MODEL` says.
- **Groq:** a paid plan allows far more tokens a minute. Genie sees that in the first answer and stops using the key.
- **OpenRouter:** only `:free` models, and every request carries a price limit of 0. If a request is charged all the same, Genie stops using the key.
- **Gemini: this one is up to you.** The free models are charged if the key's Google project has billing, and the API does not reveal that. Create the key in a project **without** a billing account.

The safest rule for all three: do not add a payment method. At the limit a provider then refuses requests instead of charging.

## Watching your quota

- Groq: [console.groq.com/settings/limits](https://console.groq.com/settings/limits). Limits refill gradually.
- Gemini: [aistudio.google.com/rate-limit](https://aistudio.google.com/rate-limit). The day resets at midnight Pacific time.
- OpenRouter: [openrouter.ai/activity](https://openrouter.ai/activity). The day resets at 00:00 UTC.

Genie also stores the provider, model, tokens and errors of every message in `conversation_messages.meta`, and logs why a provider was skipped.

## What a provider sees

It receives the messages typed to Genie, the city, diet, allergies, budget and tastes, and the dishes that were found. Genie does **not** send names, email addresses, saved addresses, user ids or confirmation ids, and it removes addresses and phone numbers it recognises in a message. An address written in an unusual way can still get through.

Google may use free-tier content to improve its products, and people may read it. Its terms also require the paid service for apps offered to users in the EEA, Switzerland or the UK. Groq says it does not train on this data. OpenRouter passes messages to whichever company hosts the model. For a public demo, say so to your users: the chat page already does.

## Deploy on Render's free plan

1. Sign up at [render.com](https://render.com) without adding a payment method.
2. Choose **New > Blueprint** and pick this repository. [render.yaml](render.yaml) creates a free web service and a free PostgreSQL database.
3. Leave the key fields empty, or fill in one. Render stores them as secrets.
4. Apply. The first start creates the tables and loads the dataset.
5. Check it. Copy `EVAL_TOKEN_SECRET` from the service's Environment page first:

```bash
EVAL_TOKEN_SECRET=the-secret npm run eval -- --url https://your-app.onrender.com --out deployed
```

The live site was set up this way. After it has slept, its first answer took 17 seconds in our test; Render says about a minute.

### Update the live site

1. Push to `main`. Render builds and deploys that commit by itself, unless auto-deploy is switched off for the service. Then choose **Manual Deploy > Deploy latest commit**.
2. Wait until the service's Events page says the deploy is live. New database migrations run at the start. Nothing has to be set by hand.
3. Check it, and compare with [LIVE_EVALUATION_RESULTS.md](LIVE_EVALUATION_RESULTS.md):

```bash
npm run audit:live -- --url https://your-app.onrender.com
```

### What the free plan really gives you

From [Render's free-plan page](https://render.com/docs/free):

| Limit        | What it means here                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sleep        | The service stops after 15 minutes without traffic and takes about a minute to wake. Orders catch up when it wakes, because progress is stored as times |
| Hours        | 750 a month for the whole workspace. After that everything stops until next month                                                                       |
| Files        | Lost at every restart. Twiggy keeps nothing in files                                                                                                    |
| **Database** | **Deleted after 30 days.** It expires 30 days after creation, with 14 days to upgrade before it is erased. 1 GB, one per workspace, no backups          |
| Bandwidth    | When a monthly allowance is used up, services are suspended if no payment method is on file, and billed if there is one                                 |

This is fine for a demo and not for data you want to keep.

### A free database that does not expire

[Neon's free plan](https://neon.com/docs/introduction/plans) has no 30-day deletion: 1 GB per project, 100 compute hours a month, 5 GB of outgoing traffic, no card. The catalogue takes about 8 MB. It sleeps when idle and wakes within the first request. While the web service is awake it keeps the database awake as well; on Neon's smallest size 100 compute hours are about 400 hours of use a month.

1. Create a project at [neon.com](https://neon.com) and copy its connection string.
2. Delete the `databases:` block from `render.yaml`, and replace the `DATABASE_URL` entry with these lines:

```yaml
- key: DATABASE_URL
  sync: false
- key: DATABASE_SSL
  value: 'true'
```

3. Paste the connection string when Render asks for it.

This combination was not tested against a live Neon project.
