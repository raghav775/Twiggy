import { z } from 'zod';

const flag = (def: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(def)
    .transform((v) => v === 'true');

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://twiggy:twiggy@localhost:5432/twiggy'),
  DATABASE_SSL: flag('false'),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
  /** Comma-separated extra origins allowed to use cookie auth. Same-origin always works. */
  ALLOWED_ORIGINS: z.string().default(''),
  /** Reverse proxies in front of the app. Exactly this many X-Forwarded-For hops are believed. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /**
   * A header in which the host names the visitor, for hosts whose own proxies hide the address.
   * Only for headers that the host sets itself and refuses from clients. Known for Render.
   */
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z0-9-]+$/i)
    .transform((h) => h.toLowerCase())
    .optional(),
  /** Off unless explicitly enabled in production; on elsewhere. */
  EVAL_TOKEN_ENABLED: z.enum(['true', 'false']).optional(),
  /** When set, POST /api/eval/token requires a matching x-eval-secret header. */
  EVAL_TOKEN_SECRET: z.string().min(16).optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(600),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(20),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(1).default(600),
  /** Simulated kitchen/rider time runs this many times faster than real time. */
  LIFECYCLE_SPEED: z.coerce.number().positive().default(10),
  /** Applied at ingestion. Off: the dataset's is_open flag alone decides whether a restaurant takes orders. */
  ENFORCE_OPEN_HOURS: flag('false'),
  /** Load the official dataset at start-up when the catalogue is empty. Useful on hosts without a shell. */
  SEED_ON_START: flag('false'),
  /** all: API, web app, Genie and MCP in one process. mcp: only the MCP endpoint, to scale it on its own. */
  SERVE: z.enum(['all', 'mcp']).default('all'),
  /** MCP endpoint Genie connects to. Defaults to this same process. */
  MCP_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** auto: the best tested free provider that has a key, or the rules engine when none has. */
  GENIE_LLM_PROVIDER: z.enum(['auto', 'groq', 'gemini', 'openrouter', 'rules']).default('auto'),
  /** Overrides the provider's default model. Only models on that provider's free tier are accepted. */
  GENIE_MODEL: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  GENIE_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
  GENIE_MAX_TOOL_CALLS: z.coerce.number().int().min(1).default(16),
  /** One turn, from the user's message to the reply. */
  GENIE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(90_000),
  /** One request to a model. A provider that takes longer is skipped. */
  GENIE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).default(30_000),
  /**
   * How many messages an hour one user may send to a language model. After that the rules engine answers.
   * A free tier is shared by every visitor, so one of them must not be able to use it all up.
   */
  GENIE_MODEL_MESSAGES_PER_HOUR: z.coerce.number().int().min(0).default(60),
  /** How long one turn may wait for a rate limit to pass before the rules engine takes over. */
  GENIE_RATE_LIMIT_WAIT_MS: z.coerce.number().int().min(0).default(15_000),
  LOG_LEVEL: z.string().default('info'),
});

export type Config = z.infer<typeof Env> & {
  evalTokenEnabled: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  // Render sets RENDER=true. Every request there comes through Cloudflare, which writes this header.
  const visitorHeader = c.CLIENT_IP_HEADER ?? (env.RENDER === 'true' ? 'cf-connecting-ip' : null);
  return {
    ...c,
    ...(visitorHeader ? { CLIENT_IP_HEADER: visitorHeader } : {}),
    evalTokenEnabled: c.EVAL_TOKEN_ENABLED
      ? c.EVAL_TOKEN_ENABLED === 'true'
      : c.NODE_ENV !== 'production',
  };
}

/** Settings that work but leave a public server more open than its owner may expect. */
export function settingsToFix(c: Config): string[] {
  return c.NODE_ENV === 'production' && c.evalTokenEnabled && !c.EVAL_TOKEN_SECRET
    ? [
        'POST /api/eval/token is on without EVAL_TOKEN_SECRET, so anyone can create evaluation users. Set the secret, or EVAL_TOKEN_ENABLED=false.',
      ]
    : [];
}
