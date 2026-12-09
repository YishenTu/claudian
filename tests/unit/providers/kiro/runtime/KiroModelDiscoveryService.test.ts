import { parseKiroModelsOutput } from '@/providers/kiro/runtime/KiroModelDiscoveryService';

// This fixture is a trimmed, real `kiro-cli chat --list-models --format json` response
// (kiro-cli 3.9.0), captured by hand during implementation. Keep it in the real snake_case
// shape kiro-cli emits, not a guessed camelCase one.
const REAL_LIST_MODELS_OUTPUT = JSON.stringify({
  models: [
    {
      model_name: 'auto',
      description: 'Models chosen by task for optimal usage and consistent quality',
      model_id: 'auto',
      context_window_tokens: 1000000,
      rate_multiplier: 1.0,
      rate_unit: 'Credit',
    },
    {
      model_name: 'claude-sonnet-5.5',
      description: 'Claude Sonnet 5.5 model with 1M context window',
      model_id: 'claude-sonnet-5.5',
      context_window_tokens: 1000000,
      rate_multiplier: 1.3,
      rate_unit: 'Credit',
    },
  ],
});

describe('parseKiroModelsOutput', () => {
  it('parses the real snake_case kiro-cli --list-models shape', () => {
    const result = parseKiroModelsOutput(REAL_LIST_MODELS_OUTPUT);

    expect(result.models).toEqual([
      {
        id: 'auto',
        name: 'auto',
        description: 'Models chosen by task for optimal usage and consistent quality',
        reasoningEfforts: [],
        supportsReasoning: false,
      },
      {
        id: 'claude-sonnet-5.5',
        name: 'claude-sonnet-5.5',
        description: 'Claude Sonnet 5.5 model with 1M context window',
        reasoningEfforts: [],
        supportsReasoning: false,
      },
    ]);
  });

  it('defaults to the first model when kiro-cli reports no explicit default', () => {
    const result = parseKiroModelsOutput(REAL_LIST_MODELS_OUTPUT);
    expect(result.defaultModelId).toBe('auto');
  });

  it('returns no models for empty or unparseable output rather than throwing', () => {
    expect(parseKiroModelsOutput('')).toEqual({ defaultModelId: null, models: [] });
    expect(parseKiroModelsOutput('not json')).toEqual({ defaultModelId: null, models: [] });
    expect(parseKiroModelsOutput('{}')).toEqual({ defaultModelId: null, models: [] });
  });

  it('accepts a bare array of model objects', () => {
    const result = parseKiroModelsOutput(JSON.stringify([
      { model_id: 'foo', model_name: 'Foo' },
    ]));
    expect(result.models).toEqual([
      { id: 'foo', name: 'Foo', description: undefined, reasoningEfforts: [], supportsReasoning: false },
    ]);
  });

  it('accepts a bare array of model id strings', () => {
    const result = parseKiroModelsOutput(JSON.stringify(['model-a', 'model-b']));
    expect(result.models).toEqual([
      { id: 'model-a', name: 'model-a', reasoningEfforts: [], supportsReasoning: false },
      { id: 'model-b', name: 'model-b', reasoningEfforts: [], supportsReasoning: false },
    ]);
  });

  it('skips entries with no usable id', () => {
    const result = parseKiroModelsOutput(JSON.stringify({ models: [{ description: 'no id here' }] }));
    expect(result.models).toEqual([]);
  });
});
