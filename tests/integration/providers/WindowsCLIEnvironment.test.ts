import { delimiter } from 'node:path';

import { buildAntigravityRuntimeEnv } from '@/providers/antigravity/runtime/AntigravityRuntimeEnvironment';
import { buildClaudeLaunchOptions } from '@/providers/claude/runtime/probeClaudeRuntime';
import { buildCodexAppServerEnvironment } from '@/providers/codex/runtime/codexAppServerSupport';
import { buildGrokRuntimeEnv } from '@/providers/grok/runtime/GrokRuntimeEnvironment';
import { buildOpencodeRuntimeEnv } from '@/providers/opencode/runtime/OpencodeRuntimeEnvironment';

const windows = { method: 'native-windows', platformFamily: 'windows', platformOs: 'windows' } as const;
const tools = '/custom tools/bin';
const environmentText = `export Path="${tools}"`;

it.each([
  ['Antigravity', () => buildAntigravityRuntimeEnv(environmentText, 'agy', windows)],
  ['Claude', () => buildClaudeLaunchOptions({ config: {}, environmentText }, '/vault', 'claude', { executionTarget: windows }).env],
  ['Codex', () => buildCodexAppServerEnvironment({ environmentText }, windows)],
  ['Grok', () => buildGrokRuntimeEnv(environmentText, 'grok', windows)],
  ['OpenCode', () => buildOpencodeRuntimeEnv(environmentText, 'opencode', process.env, windows)],
] as const)('%s gives configured Windows Path priority over inherited tools at launch', (_, launch) => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  try {
    expect(launch()?.PATH?.split(delimiter)[0]).toBe(tools);
  } finally {
    platform.mockRestore();
  }
});
