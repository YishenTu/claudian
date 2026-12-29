// @test-ci {"inputs":["tests/helpers/providers/LocalModel.mjs","src/providers/opencode/**","tests/{unit,integration}/providers/opencode/**"]}

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createReadingClaudianAPI } from '@test/helpers/features/chat/ReadingClaudianAPI';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { unconfiguredSessionTools } from '@test/helpers/sessionToolPort';
import { testDate } from '@test/helpers/testClock';
import { nativeOpencodeCLI as cli, startLocalModel } from '@test/helpers/WSLNativeCLI';
import { hasNativeWSL } from '@test/helpers/WSLNativeTarget';
import spawn from 'cross-spawn';
import { onTestFinished } from 'vitest';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { getInstallationKey } from '@/core/device/InstallationKey';
import type { ProviderSessionConfig } from '@/core/execution';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { getOpencodeWorkspaceServices } from '@/providers/opencode/app/OpencodeWorkspaceServices';
import { OpencodeHTTPSessionKernel } from '@/providers/opencode/execution/OpencodeHTTPSessionKernel';
import { OpencodeSessionPersistence } from '@/providers/opencode/execution/OpencodeSessionPersistence';
import { opencodeProviderRegistration } from '@/providers/opencode/registration';
import { opencodeHostPath, opencodeTargetPath } from '@/providers/opencode/runtime/OpencodeExecutionTarget';

registerProviderModules([claudeProviderRegistration, opencodeProviderRegistration]);

// Observe the real wsl.exe children; the OS process boundary is not replaced.
vi.mock('cross-spawn', async importOriginal => ({ default: vi.fn((await importOriginal<{ default: typeof spawn }>()).default) }));
const { default: nativeSpawn } = await vi.importActual<{ default: typeof spawn }>('cross-spawn');

const available = hasNativeWSL();

describe.skipIf(!available || !cli)('native OpenCode WSL adoption', () => {
  it.each(['drive', 'distro'] as const)('runs auth/SSE, MCP relay, store binding and API read from a %s vault', { timeout: 120_000 }, async location => {
    const target = await resolveExecutionTargetAsync({ settings: { installationMethod: 'wsl', wslDistroOverride: '' } });
    const root = await mkdtemp(location === 'drive'
      ? path.join(tmpdir(), 'claudian-opencode-wsl-')
      : path.win32.join(opencodeHostPath('/tmp', target), 'claudian-opencode-wsl-'));
    // Keep cleanup errors separate so they cannot hide a failed native assertion.
    onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const targetRoot = opencodeTargetPath(root, target);
    await mkdir(path.join(root, 'home'));
    const { url: modelURL, log } = await startLocalModel(target, root, 'Reply from OpenCode in WSL.');
    const list = vi.fn(async () => ({ sessions: [{ sessionId: 'peer', title: 'WSL relay 中文', provider: 'opencode', status: 'idle' as const, active: false, lastActivityAt: testDate().toISOString() }] }));
    const environmentText = Object.entries({
      HOME: `${targetRoot}/home`, XDG_CONFIG_HOME: `${targetRoot}/config`, XDG_CACHE_HOME: `${targetRoot}/cache`,
      XDG_DATA_HOME: '', OPENCODE_CONFIG: '',
      OPENCODE_DB: location === 'distro' ? `${targetRoot}/custom/native.db` : '',
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { fake: { package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `${modelURL}/v1`, apiKey: 'test-only' }, models: { fake: { name: 'Fake', limit: { context: 32768, output: 4096 } } } } }, model: 'fake/fake' }),
    }).map(([key, value]) => `${key}=${value}`).join('\n');
    const key = getInstallationKey();
    const fixture = await createFeatureHostFixture({
      settings: { providerConfigs: { opencode: {
        enabled: true, cliPathsByHost: { [key]: cli! },
        installationMethodsByHost: { [key]: 'wsl' }, wslDistroOverridesByHost: { [key]: target.distroName! },
        environmentVariables: environmentText,
      } } },
      providerOverrides: { workingDirectory: root, getResolvedProviderCliPath: async () => cli! },
    });
    await ProviderWorkspaceRegistry.ensureInitialized(fixture.providerHost, 'opencode');
    const service = getOpencodeWorkspaceServices().serverService;
    const host = fixture.providerHost.getRuntimeHost('opencode');
    const config: ProviderSessionConfig = { workingDirectory: root, lifecycle: 'persistent', nativePersistence: 'provider-default', interactionPort: { requestApproval: async request => ({ interactionId: request.interactionId, value: 'Allow once' }), askUserQuestion: async request => ({ interactionId: request.interactionId, answers: {} }), dismissInteraction() {} }, sessionTools: { ...unconfiguredSessionTools, list } };
    const output: unknown[] = [];
    const kernel = new OpencodeHTTPSessionKernel({ host, config, getActiveTurnId: () => 'wsl', sessionInstanceId: 'wsl', onClosed: error => output.push(error), onNativeOutput: event => output.push(event) }, service, new OpencodeSessionPersistence(config));
    let serverURL: string | undefined;
    vi.mocked(spawn).mockImplementation((command, args, options) => {
      const child = nativeSpawn(command, args, options);
      let text = '';
      child.stdout?.on('data', chunk => {
        text += String(chunk);
        if (serverURL || !text.startsWith('{') || !text.includes('\n')) return;
        try { const ready = JSON.parse(text.slice(0, text.indexOf('\n'))) as { url?: string }; if (ready.url) serverURL = ready.url; } catch { /* Environment and version probes are not readiness records. */ }
      });
      return child;
    });
    let messaging: SessionMessagingService | undefined;
    try {
      await kernel.connect({ profile: 'managed', systemPrompt: `Working directory: ${targetRoot}` });
      const session = await kernel.openSession();
      const expectedDatabase = opencodeHostPath(location === 'drive' ? `${targetRoot}/home/.local/share/opencode/opencode.db` : `${targetRoot}/custom/native.db`, target);
      expect(session.databasePath).toBe(expectedDatabase);
      expect(serverURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+/u);
      expect([401, 403]).toContain((await fetch(new URL('/api/info', serverURL))).status);
      await kernel.setModel(session.sessionId, 'fake/fake');
      await kernel.prompt(session.sessionId, { text: 'List sessions', files: [], userTextLength: 13 }, { toolPolicy: { kind: 'provider-default' }, signal: AbortSignal.timeout(40_000), autoApprove: true });
      expect(list).toHaveBeenCalledTimes(1);
      expect(output).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'tool_completed', isError: false, content: expect.stringContaining('WSL relay 中文') })]));
      const environment = await service.targetEnvironment.resolve(target, root, environmentText, cli!);
      const control = await service.acquire(cli!, root, environment, undefined, target);
      try {
        expect(await control.request(`/api/session/${session.sessionId}`)).toMatchObject({ data: { location: { directory: targetRoot } } });
      } finally { await control.dispose(); }
      // The public API must hydrate the Linux database through the same provider policy.
      const repository = new ConversationRepository({
        providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator, getSettings: () => fixture.settings, getVaultPath: () => root, onConversationDeleted: async () => undefined,
        persistence: new ConversationPersistenceStore(fixture.vault.files, fixture.storage.installationKey),
      });
      repository.replaceAll([{ id: 'conversation', providerId: 'opencode', sessionId: session.sessionId, messages: [], title: 'WSL', providerState: { databasePath: session.databasePath }, createdAt: testDate().getTime(), lastActivityAt: testDate().getTime() }]);
      const chatHost: ChatFeatureHost = await createChatFeatureHost({
        fixture, sessionRuntimes: createSessionRuntimePool(() => chatHost),
        ensureConversationMetadataLoaded: async () => undefined,
        getConversationById: id => repository.loadHistory(id),
      });
      messaging = new SessionMessagingService({ getHost: () => chatHost, getActiveConversationId: () => null, refreshModelControls: () => undefined });
      expect(await createReadingClaudianAPI(messaging).read('conversation')).toContain('Reply from OpenCode in WSL.');
      const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { messages?: Array<{ role: string; content: unknown }> });
      expect(requests.flatMap(request => request.messages ?? [])).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', content: expect.stringContaining('WSL relay 中文') })]));
    } finally {
      await messaging?.dispose();
      await kernel.dispose();
      await ProviderWorkspaceRegistry.disposeInitialized();
      await fixture.dispose();
    }
  });
});
