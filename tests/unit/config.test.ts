import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('which engine Genie uses', () => {
  it('needs no model settings for the rules engine', () => {
    expect(loadConfig({}).genieModel).toBeNull();
    expect(
      loadConfig({ GENIE_PROVIDER: 'rules', ANTHROPIC_API_KEY: 'k', GENIE_MODEL: 'm' }).genieModel,
    ).toBeNull();
  });
  it('uses the model that was named once there is a key', () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: 'k', GENIE_MODEL: 'some-model' }).genieModel).toBe(
      'some-model',
    );
  });
  it('refuses to start with a key but no model, and says what to do', () => {
    for (const GENIE_MODEL of [undefined, ''])
      expect(() => loadConfig({ ANTHROPIC_API_KEY: 'k', GENIE_MODEL })).toThrow(
        /GENIE_MODEL is not set.*GENIE_PROVIDER=rules/s,
      );
    expect(() => loadConfig({ GENIE_PROVIDER: 'anthropic' })).toThrow(/GENIE_MODEL is not set/);
  });
});
