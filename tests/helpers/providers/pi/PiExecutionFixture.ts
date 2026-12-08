import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import type { ProviderExecutionRequest, ProviderSessionConfig } from '@/core/execution';

export async function createHost(resolveCliPath: () => string = () => '/bin/pi') {
  return (await createProviderHostFixture({
    overrides: { workingDirectory: '/vault', getResolvedProviderCliPath: vi.fn(async () => resolveCliPath()) },
    settings: {
      effortLevel: 'off',
      mediaFolder: 'media',
      model: 'pi:anthropic/claude-sonnet-4',
      providerConfigs: {
        pi: {
          discoveredModels: [{
            encodedId: 'pi:anthropic/claude-sonnet-4',
            id: 'claude-sonnet-4',
            input: ['text', 'image'],
            label: 'Claude Sonnet 4',
            provider: 'anthropic',
            reasoning: true,
            thinkingLevels: ['off', 'high'],
          }],
          enabled: true,
          visibleModels: ['pi:anthropic/claude-sonnet-4'],
        },
      },
      systemPrompt: '',
      userName: '',
    },
  })).host;
}

export function createConfig(
  overrides: Partial<ProviderSessionConfig> = {},
): ProviderSessionConfig {
  return {
    interactionPort: {
      askUserQuestion: vi.fn(),
      dismissInteraction: vi.fn(),
      requestApproval: vi.fn(),
    },
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    workingDirectory: '/vault',
    ...overrides,
  };
}

export function createRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): ProviderExecutionRequest {
  return {
    configuration: {
      model: 'pi:anthropic/claude-sonnet-4',
      reasoning: 'high',
      systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' },
    },
    input: [{ text: 'Hello Pi', type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
    ...overrides,
  };
}
