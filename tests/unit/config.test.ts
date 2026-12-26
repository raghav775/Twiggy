import { describe, expect, it } from 'vitest';
import { createProviders, planProviders, REGISTRY } from '../../src/agent/providers/index.js';
import { loadConfig } from '../../src/config.js';

const plan = (env: Record<string, string>) => {
  const { plan: p, problems } = planProviders(loadConfig(env));
  return { models: p.map((x) => `${x.name}:${x.model}`), problems };
};
const [groq, gemini, openrouter] = (['groq', 'gemini', 'openrouter'] as const).map(
  (n) => `${n}:${REGISTRY[n].defaults[0]}`,
);
const ALL = { GROQ_API_KEY: 'a', GEMINI_API_KEY: 'b', OPENROUTER_API_KEY: 'c' };

describe('which models Genie uses', () => {
  it('needs no key and no setting: the rules engine answers', () => {
    expect(plan({})).toEqual({ models: [], problems: [] });
    expect(plan({ GROQ_API_KEY: '', GENIE_MODEL: '' })).toEqual({ models: [], problems: [] });
  });
  it('uses whichever keys there are, best tested first, and never needs them all', () => {
    expect(plan(ALL).models).toEqual([gemini, groq, openrouter]);
    expect(plan({ OPENROUTER_API_KEY: 'c' }).models).toEqual([openrouter]);
  });
  it('puts the provider that was named first and keeps the others as a fallback', () => {
    expect(plan({ ...ALL, GENIE_LLM_PROVIDER: 'openrouter' }).models).toEqual([
      openrouter,
      gemini,
      groq,
    ]);
  });
  it('uses no provider when told to use rules, whatever keys exist', () => {
    expect(plan({ ...ALL, GENIE_LLM_PROVIDER: 'rules' })).toEqual({ models: [], problems: [] });
  });
  it('uses a named free model first, with or without naming its provider', () => {
    const named = 'groq:qwen/qwen3.8-27b';
    for (const GENIE_LLM_PROVIDER of ['auto', 'groq']) {
      const p = plan({ ...ALL, GENIE_LLM_PROVIDER, GENIE_MODEL: 'qwen/qwen3.8-27b' });
      expect(p.models[0]).toBe(named);
      expect(p.models).toContain(gemini);
      expect(p.problems).toEqual([]);
    }
  });
  it.each([
    ['groq', 'llama-3.3-70b-versatile'],
    ['gemini', 'gemini-4-carbon'],
    ['openrouter', 'openai/gpt-oss-120b'],
    ['openrouter', 'z-ai/glm-5.3:free,z-ai/glm-5.3'],
    ['auto', 'some/paid-model'],
  ])('never uses a model that is not free (%s, %s), says why, and still starts', (name, model) => {
    const p = plan({ ...ALL, GENIE_LLM_PROVIDER: name, GENIE_MODEL: model });
    expect(p.models).not.toContain(`${name}:${model}`);
    expect(p.models).toEqual(expect.arrayContaining([groq, gemini, openrouter]));
    expect(p.models).toHaveLength(3);
    expect(p.problems[0]).toMatch(/not on the free tier/);
  });
  it('says when the named provider has no key', () => {
    const p = plan({ GENIE_LLM_PROVIDER: 'groq', GEMINI_API_KEY: 'b' });
    expect(p.models).toEqual([gemini]);
    expect(p.problems).toEqual(['GENIE_LLM_PROVIDER is groq, but GROQ_API_KEY is not set.']);
  });
  it('defaults only to models on its own free lists', () => {
    for (const r of Object.values(REGISTRY)) expect(r.defaults.every(r.free)).toBe(true);
  });
  it('creates one provider per planned model', () => {
    const { providers } = createProviders(loadConfig(ALL));
    expect(providers.map((p) => `${p.name}:${p.model}`)).toEqual([gemini, groq, openrouter]);
  });
  it('rejects an unknown provider name instead of guessing', () => {
    expect(() => loadConfig({ GENIE_LLM_PROVIDER: 'openai' })).toThrow(/GENIE_LLM_PROVIDER/);
  });
});
