import {
  decodeRovoModelId,
  encodeRovoModelId,
  isRovoModelSelectionId,
  readRovoSessionModels,
} from '@/providers/rovo/models';
import {
  resolveRovoNativeMode,
  shouldAutoApproveRovoPermission,
} from '@/providers/rovo/permissionModes';
import { inferRovoAgentHome } from '@/providers/rovo/runtime/RovoRuntimeEnvironment';

describe('Rovo provider helpers', () => {
  it('encodes and decodes rovo model selection IDs', () => {
    expect(encodeRovoModelId('GPT-6.1 Sol')).toBe('rovo/GPT-6.1 Sol');
    expect(encodeRovoModelId('rovo/Claude Sonnet 5')).toBe('rovo/Claude Sonnet 5');
    expect(decodeRovoModelId('rovo/GPT-6.1 Sol')).toBe('GPT-6.1 Sol');
    expect(decodeRovoModelId('claude-code/sonnet')).toBeNull();
    expect(isRovoModelSelectionId('rovo/Auto')).toBe(true);
    expect(isRovoModelSelectionId('antigravity/gemini')).toBe(false);
  });

  it('extracts models and contextWindow metadata from ACP session models', () => {
    const parsed = readRovoSessionModels({
      availableModels: [
        { modelId: 'Auto', name: 'Auto' },
        {
          _meta: { 'atlassian:rovo/contextWindow': 922000, 'atlassian:rovo/creditCostMultiplier': 0.5 },
          modelId: 'GPT-6.1 Sol',
          name: 'GPT-6.1 Sol',
        },
        {
          _meta: { 'atlassian:rovo/contextWindow': 1000000 },
          modelId: 'Claude Sonnet 5',
          name: 'Claude Sonnet 5',
        },
      ],
      currentModelId: 'GPT-6.1 Sol',
    });

    expect(parsed.currentModelId).toBe('GPT-6.1 Sol');
    expect(parsed.models).toEqual([
      { displayName: 'Auto', rawId: 'Auto' },
      { contextWindow: 922000, displayName: 'GPT-6.1 Sol', rawId: 'GPT-6.1 Sol' },
      { contextWindow: 1000000, displayName: 'Claude Sonnet 5', rawId: 'Claude Sonnet 5' },
    ]);
  });

  it('maps Claudian permission modes to Rovo native ACP modes', () => {
    expect(resolveRovoNativeMode('normal')).toBe('default');
    expect(resolveRovoNativeMode('ask')).toBe('ask');
    expect(resolveRovoNativeMode('acceptEdits')).toBe('default');
    expect(resolveRovoNativeMode('yolo')).toBe('YOLO');
    expect(shouldAutoApproveRovoPermission('yolo', 'execute')).toBe(true);
    expect(shouldAutoApproveRovoPermission('acceptEdits', 'edit')).toBe(true);
    expect(shouldAutoApproveRovoPermission('acceptEdits', 'execute')).toBe(false);
    expect(shouldAutoApproveRovoPermission('normal', 'edit')).toBe(false);
  });

  it('infers AGENT_HOME from Windows current and bin binary paths', () => {
    expect(inferRovoAgentHome('C:\\Users\\demo\\AppData\\Local\\Programs\\rovo\\current\\atlassian_cli_rovodev.exe'))
      .toBe('C:\\Users\\demo\\AppData\\Local\\Programs\\rovo');
    expect(inferRovoAgentHome('C:\\Users\\demo\\AppData\\Local\\Programs\\rovo\\bin\\rovo.cmd'))
      .toBe('C:\\Users\\demo\\AppData\\Local\\Programs\\rovo');
    expect(inferRovoAgentHome('rovo')).toBeNull();
  });
});
