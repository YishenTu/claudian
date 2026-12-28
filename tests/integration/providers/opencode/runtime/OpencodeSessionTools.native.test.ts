// @test-ci {"inputs":["tests/helpers/providers/LocalModel.mjs"]}
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { unconfiguredSessionTools } from '@test/helpers/sessionToolPort';
import { testDate } from '@test/helpers/testClock';
import { startLocalModel } from '@test/helpers/WSLNativeCLI';
import { onTestFinished } from 'vitest';

import type { ProviderSessionConfig } from '@/core/execution';
import { OpencodeHTTPSessionKernel } from '@/providers/opencode/execution/OpencodeHTTPSessionKernel';
import { OpencodeSessionPersistence } from '@/providers/opencode/execution/OpencodeSessionPersistence';
import { OpencodeServerService } from '@/providers/opencode/http/OpencodeServerService';
import { resolveOpencodeTarget } from '@/providers/opencode/runtime/OpencodeExecutionTarget';

interface FakeLLMRequest {
  tools?: Array<{ function?: { name?: string } }>;
  messages?: Array<{ role: string; content?: unknown }>;
}

// Opt in with a real installed v2 binary. The normal suite has no OpenCode installation dependency.
const cli = process.env.CLAUDIAN_OPENCODE_NATIVE_CLI;
it.skipIf(!cli)('attaches session tools over MCP and names the calling session in OpenCode v2', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'claudian-opencode-native-'));
  const list = vi.fn(async () => ({ sessions: [{ sessionId: 'peer', title: 'Verified 中文', provider: 'opencode', status: 'idle' as const, active: false, lastActivityAt: testDate().toISOString() }] }));
  const context = vi.fn(async () => ({ folderPath: 'Research', files: ['Research/Map.html'], backlinks: [] }));
  const outputs: unknown[] = [];
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const fixture = await createProviderHostFixture({ overrides: { workingDirectory: root, getResolvedProviderCliPath: async () => cli! } });
  const service = new OpencodeServerService(fixture.host.sessionToolEndpoint);
  const host = fixture.host.getRuntimeHost('opencode');
  const target = await resolveOpencodeTarget(host.config, root);
  const { url, log } = await startLocalModel(target, root, 'Verified result.', 'list-and-context');
  const env = {
    HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'), XDG_CACHE_HOME: path.join(root, 'cache'),
    OPENCODE_CONFIG: '', OPENCODE_DB: path.join(root, 'native.db'), OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { fake: { name: 'Fake', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `${url}/v1`, apiKey: 'test-only' }, models: { fake: { name: 'Fake', limit: { context: 32768, output: 4096 } } } } }, model: 'fake/fake' }),
  };
  await mkdir(env.HOME);
  Object.assign(fixture.settings.providerConfigs, { opencode: { enabled: true, environmentVariables: Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n') } });
  const config: ProviderSessionConfig = { workingDirectory: root, lifecycle: 'persistent', nativePersistence: 'provider-default', interactionPort: { requestApproval: async request => ({ interactionId: request.interactionId, value: 'Allow once' }), askUserQuestion: async request => ({ interactionId: request.interactionId, answers: {} }), dismissInteraction() {} }, sessionTools: { ...unconfiguredSessionTools, list, context } };
  const kernel = new OpencodeHTTPSessionKernel({ host, config, getActiveTurnId: () => 'native-test', sessionInstanceId: 'native-test', onClosed: error => outputs.push(error), onNativeOutput: event => outputs.push(event) }, service, new OpencodeSessionPersistence(config));
  try {
    await kernel.connect({ profile: 'managed', systemPrompt: 'Call the session tool then finish.' });
    const session = await kernel.openSession();
    const environment = await service.targetEnvironment.resolve(target, root, host.environmentText, cli!);
    const control = await service.acquire(cli!, root, environment, undefined, target);
    try {
      expect(await control.request(`/api/session/${session.sessionId}`)).toMatchObject({ data: { location: { directory: root } } });
    } finally { await control.dispose(); }
    await kernel.setModel(session.sessionId, 'fake/fake');
    await kernel.prompt(session.sessionId, { text: 'List sessions', files: [], userTextLength: 13 }, { toolPolicy: { kind: 'provider-default' }, signal: AbortSignal.timeout(25_000), autoApprove: true });
    expect(list).toHaveBeenCalledTimes(1);
    const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as FakeLLMRequest);
    expect(context).toHaveBeenCalledWith({ action: 'artifacts' }, expect.any(AbortSignal));
    expect(requests.flatMap(request => request.tools ?? []).map(tool => tool.function?.name)).toEqual(expect.arrayContaining([
      'claudian_sessions_claudian_list_destinations', 'claudian_sessions_claudian_context',
    ]));
    expect(requests.flatMap(request => request.messages ?? [])).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', content: expect.stringContaining('Verified 中文') }),
      expect.objectContaining({ role: 'tool', content: expect.stringContaining('Research/Map.html') }),
    ]));
    expect(outputs).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'tool_completed', isError: false })]));
  } finally {
    await kernel.dispose();
    await service.dispose();
    await fixture.dispose();
  }
});
