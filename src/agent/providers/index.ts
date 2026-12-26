import type { Config } from '../../config.js';
import type { ChatCompletionsProvider, ProviderOptions } from './chat-completions.js';
import { GEMINI_FREE, GeminiProvider } from './gemini.js';
import { GROQ_FREE, GroqProvider } from './groq.js';
import { isFreeOnOpenRouter, OpenRouterProvider } from './openrouter.js';

export const PROVIDER_NAMES = ['groq', 'gemini', 'openrouter'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

interface Entry {
  make: new (model: string, o: ProviderOptions) => ChatCompletionsProvider;
  key: 'GROQ_API_KEY' | 'GEMINI_API_KEY' | 'OPENROUTER_API_KEY';
  /** The models used when none is named, best first. MODEL_BENCHMARK.md has the evidence. */
  defaults: string[];
  /** Whether the provider serves this model on its free tier. */
  free: (model: string) => boolean;
  /** For messages about a model that is not. */
  hint: string;
}
export const REGISTRY: Record<ProviderName, Entry> = {
  groq: {
    make: GroqProvider,
    key: 'GROQ_API_KEY',
    defaults: ['openai/gpt-oss-120b'],
    free: (m) => (GROQ_FREE as readonly string[]).includes(m),
    hint: GROQ_FREE.join(', '),
  },
  gemini: {
    make: GeminiProvider,
    key: 'GEMINI_API_KEY',
    defaults: ['gemini-3.5-flash-lite'],
    free: (m) => (GEMINI_FREE as readonly string[]).includes(m),
    hint: GEMINI_FREE.join(', '),
  },
  openrouter: {
    make: OpenRouterProvider,
    key: 'OPENROUTER_API_KEY',
    defaults: ['prime-intellect/intellect-4:free'],
    free: isFreeOnOpenRouter,
    hint: 'any model id that ends in ":free"',
  },
};

/** Best tested provider first. */
const RANKING: ProviderName[] = ['gemini', 'groq', 'openrouter'];

/**
 * Which models Genie may use, in order. A setting that cannot be honoured is reported and left out:
 * shopping has to keep working when the assistant is set up wrongly.
 */
export function planProviders(c: Config): {
  plan: { name: ProviderName; model: string }[];
  problems: string[];
} {
  const problems: string[] = [];
  const wanted = c.GENIE_LLM_PROVIDER;
  if (wanted === 'rules') return { plan: [], problems };
  const model = c.GENIE_MODEL;
  // A model named without a provider belongs to whichever provider has it.
  const owner =
    wanted !== 'auto'
      ? wanted
      : model
        ? RANKING.find((n) => REGISTRY[n].free(model) && c[REGISTRY[n].key])
        : undefined;
  if (model && !(owner && REGISTRY[owner].free(model)))
    problems.push(
      `GENIE_MODEL "${model}" is not on the free tier of ${owner ?? 'any provider that has a key'}, so it is not used. Free models: ${(owner ? [owner] : RANKING).map((n) => `${n}: ${REGISTRY[n].hint}`).join('; ')}.`,
    );
  if (wanted !== 'auto' && !c[REGISTRY[wanted].key])
    problems.push(`GENIE_LLM_PROVIDER is ${wanted}, but ${REGISTRY[wanted].key} is not set.`);
  const order = owner ? [owner, ...RANKING.filter((n) => n !== owner)] : RANKING;
  const plan = order
    .filter((n) => c[REGISTRY[n].key])
    .flatMap((name) => {
      const own = name === owner && model && REGISTRY[name].free(model) ? [model] : [];
      return [...new Set([...own, ...REGISTRY[name].defaults])].map((m) => ({ name, model: m }));
    });
  return { plan, problems };
}

export function createProviders(c: Config): {
  providers: ChatCompletionsProvider[];
  problems: string[];
} {
  const { plan, problems } = planProviders(c);
  return {
    problems,
    providers: plan.map(
      ({ name, model }) =>
        new REGISTRY[name].make(model, {
          apiKey: c[REGISTRY[name].key]!,
          effort: c.GENIE_EFFORT,
          timeoutMs: c.GENIE_REQUEST_TIMEOUT_MS,
        }),
    ),
  };
}
