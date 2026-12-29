import type { SDKControlInitializeResponse } from '@anthropic-ai/claude-agent-sdk';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { testDate, testTime } from '@test/helpers/testClock';

const native = await vi.importActual<typeof import('@test/__mocks__/claude-agent-sdk')>('@anthropic-ai/claude-agent-sdk');

import type { SlashCommand } from '@/core/types';
import {
  createClaudeWorkspaceServices,
} from '@/providers/claude/app/ClaudeWorkspaceServices';
import type { ClaudeCommandCatalog } from '@/providers/claude/commands/ClaudeCommandCatalog';
import { getClaudeProviderSettings } from '@/providers/claude/settings';

/** A host whose Claude runtime probes reach the native SDK port, which counts Claude Code launches. */
async function runtimeProbeHost() {
  const fixture = await createProviderHostFixture({
    settings: { providerConfigs: { claude: { enabled: true, visibleModels: ['sonnet'] } } },
    overrides: { workingDirectory: '/vault', getResolvedProviderCliPath: async () => '/bin/claude' },
  });
  return fixture;
}

/** Claude Code's initialization answer; `commands` is what the CLI reports, once `answer` settles. */
function nativeRuntime(
  commands: Array<{ name: string; description: string }>,
  answer?: Promise<void>,
  onAsked?: () => void,
) {
  native.setMockMessages([{ type: 'system', subtype: 'init', session_id: 'probe', skills: [] }], { appendResult: false });
  native.setMockInitializationResult(async () => {
    const reported = commands.map(command => ({ ...command, argumentHint: '' }));
    onAsked?.();
    await answer;
    return {
      commands: reported, models: [{ value: 'sonnet', displayName: 'Sonnet', description: '' }],
      agents: [], account: {}, output_style: 'default', available_output_styles: [],
    } as unknown as SDKControlInitializeResponse;
  });
  native.setMockSupportedCommandsImplementation(async () => {
    await answer;
    return commands.map(command => ({ ...command, argumentHint: '' }));
  });
}

describe('ClaudeWorkspaceServices', () => {
  beforeEach(() => { native.resetMockMessages(); });

  it('lists the commands a model discovery reported without launching Claude Code again', async () => {
    const { host: plugin, lifecycle: registry } = await runtimeProbeHost();
    nativeRuntime([{ name: 'review', description: 'Review changes' }]);
    const services = await createClaudeWorkspaceServices(plugin);

    await services.modelCatalog!.refresh({ force: true });
    expect(native.getQueryCallCount()).toBe(1);
    const entries = await services.commandCatalog.listDropdownEntries({
      signal: new AbortController().signal,
    });

    expect(entries.map(entry => entry.name)).toEqual(['review']);
    expect(native.getQueryCallCount()).toBe(1);
    await services.dispose();
    await registry.dispose();
  });

  it('re-probes commands after a refresh that overtook a model discovery in flight', async () => {
    const { host: plugin, lifecycle: registry } = await runtimeProbeHost();
    let answer!: () => void;
    let asked!: () => void;
    const probing = new Promise<void>(resolve => { asked = resolve; });
    nativeRuntime(
      [{ name: 'stale', description: 'Reported before the refresh' }],
      new Promise(resolve => { answer = resolve; }),
      asked,
    );
    const services = await createClaudeWorkspaceServices(plugin);
    const discovery = services.modelCatalog!.refresh({ force: true });
    await probing;

    await (services.commandCatalog as ClaudeCommandCatalog).quiesceForEnvironmentChange();
    answer();
    await discovery;
    nativeRuntime([{ name: 'fresh', description: 'Reported after the refresh' }]);
    const entries = await services.commandCatalog.listDropdownEntries({
      signal: new AbortController().signal,
    });

    expect(entries.map(entry => entry.name)).toEqual(['fresh']);
    expect(native.getQueryCallCount()).toBe(2);
    await services.dispose();
    await registry.dispose();
  });

  it.each([true, false])('does not fetch on workspace creation or configuration invalidation (enabled: %s)', async enabled => {
    const { host: plugin, lifecycle: registry, settings } = await createProviderHostFixture();
    settings.providerConfigs = { claude: { enabled, visibleModels: [] } };
    const catalogProbe = vi.fn().mockResolvedValue({ models: [{ value: 'sdk-only', label: 'SDK model', description: '' }], outputStyles: [] });
    const services = await createClaudeWorkspaceServices(plugin, { catalogProbe });
    expect(catalogProbe).not.toHaveBeenCalled();
    await registry.runTransition(['claude'], async () => {});
    expect(services.modelCatalog!.getSnapshot().stale).toBe(true);
    expect(catalogProbe).not.toHaveBeenCalled();
    await services.dispose();
    await registry.dispose();
  });

  it.each([false, true])('fences panel discovery across a runtime transition (start during transition: %s)', async startDuring => {
    const { host: plugin, lifecycle: registry, settings } = await createProviderHostFixture();
    settings.providerConfigs = { claude: { enabled: true, visibleModels: ['sonnet'] } };
    let started!: () => void;
    const probeStarted = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    let signal!: AbortSignal;
    const rows = [{ value: 'sonnet', label: 'Sonnet', description: '' }];
    const catalogProbe = vi.fn((_host, probeSignal) => {
      signal = probeSignal;
      started();
      return new Promise<{ models: typeof rows; outputStyles: string[] }>(resolve => {
        release = () => resolve({ models: rows, outputStyles: [] });
        signal.addEventListener('abort', () => resolve({ models: [], outputStyles: [] }), { once: true });
      });
    });
    const services = await createClaudeWorkspaceServices(plugin, { catalogProbe });
    const catalog = services.modelCatalog!;
    let discovery: Promise<unknown> | undefined;
    const ready = () => { discovery = catalog.refresh(); };
    if (!startDuring) { ready(); await probeStarted; }
    await registry.runTransition(['claude'], async () => {
      if (startDuring) ready();
      settings.userName = 'Updated name';
    });
    await probeStarted;
    expect(signal.aborted).toBe(!startDuring);
    release();
    await discovery;
    expect(getClaudeProviderSettings(plugin.settings).discoveredModels).toEqual(startDuring ? rows : []);
    expect(catalogProbe).toHaveBeenCalledTimes(1);
    await services.dispose();
    await registry.dispose();
  });

  it('quiesces the command probe before a Claude provider transition mutation', async () => {
    const { host: plugin, lifecycle: registry } = await createProviderHostFixture();
    let releaseProbe!: () => void;
    let releaseMutation!: () => void;
    let probeSignal: AbortSignal | undefined;
    let notifyAborted!: () => void;
    const aborted = new Promise<void>(resolve => { notifyAborted = resolve; });
    let notifyMutation!: () => void;
    const mutation = new Promise<void>(resolve => { notifyMutation = resolve; });
    const commandProbe = vi.fn()
      .mockImplementationOnce((signal?: AbortSignal) => {
        probeSignal = signal;
        signal?.addEventListener('abort', () => notifyAborted(), { once: true });
        return new Promise<SlashCommand[]>((resolve) => {
          releaseProbe = () => resolve([]);
        });
      })
      .mockResolvedValueOnce([
        { id: 'sdk:fresh', name: 'fresh', content: '', source: 'sdk' },
      ]);
    const services = await createClaudeWorkspaceServices(
      plugin,
      { commandProbe },
    );
    const load = services.commandCatalog.listDropdownEntries({});
    await Promise.resolve();

    let mutationStarted = false;
    const transition = registry.runTransition(['claude'], async () => {
      mutationStarted = true;
      notifyMutation();
      await new Promise<void>((resolve) => {
        releaseMutation = resolve;
      });
    });
    await aborted;

    expect(probeSignal?.aborted).toBe(true);
    expect(mutationStarted).toBe(false);

    releaseProbe();
    await expect(load).resolves.toEqual([]);
    await mutation;
    expect(mutationStarted).toBe(true);

    await expect(
      services.commandCatalog.listDropdownEntries({}),
    ).resolves.toEqual([]);
    expect(commandProbe).toHaveBeenCalledTimes(1);

    releaseMutation();
    await transition;
    await expect(
      services.commandCatalog.listDropdownEntries({}),
    ).resolves.toEqual([
      expect.objectContaining({ name: 'fresh' }),
    ]);
    expect(commandProbe).toHaveBeenCalledTimes(2);

    await services.dispose();
    await registry.dispose();
  });

  it('unregisters its transition hook and awaits probe abortion on disposal', async () => {
    const { host: plugin, lifecycle: registry } = await createProviderHostFixture();
    const register = vi.spyOn(registry, 'registerTransitionHook');
    let releaseProbe!: () => void;
    let probeSignal: AbortSignal | undefined;
    const commandProbe = vi.fn((signal?: AbortSignal) => {
      probeSignal = signal;
      return new Promise<[]>((resolve) => {
        releaseProbe = () => resolve([]);
      });
    });
    const services = await createClaudeWorkspaceServices(
      plugin,
      { commandProbe },
    );
    const load = services.commandCatalog.listDropdownEntries({});
    await Promise.resolve();

    let disposed = false;
    const disposal = services.dispose().then(() => {
      disposed = true;
    });

    const hook = register.mock.calls[0][1];
    const beforeTransition = vi.spyOn(hook, 'beforeTransition');
    expect(probeSignal?.aborted).toBe(true);
    await Promise.resolve();
    expect(disposed).toBe(false);

    releaseProbe();
    await expect(load).resolves.toEqual([]);
    await disposal;
    expect(disposed).toBe(true);
    await registry.runTransition(['claude'], async () => {});
    expect(beforeTransition).not.toHaveBeenCalled();

    await registry.dispose();
  });

  describe('plan usage', () => {
    async function readUsage(usage: Parameters<typeof native.setMockUsage>[0]) {
      const { host: plugin, lifecycle: registry } = await runtimeProbeHost();
      native.setMockUsage(usage);
      const services = await createClaudeWorkspaceServices(plugin);
      onTestFinished(async () => {
        await services.dispose();
        await registry.dispose();
      });
      return services.accountUsage!.read(new AbortController().signal);
    }

    it('reads the plan limits and each model\'s own, without a prompt, the user\'s MCP servers or a saved session', async () => {
      const resets = { fiveHour: { hours: 2 }, weekly: { days: 3 } };
      expect(await readUsage({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 40, resets_at: testTime(resets.fiveHour) },
          seven_day: { utilization: 11, resets_at: testTime(resets.weekly) },
          seven_day_opus: null,
          model_scoped: [{ display_name: 'Fable', utilization: 0, resets_at: null }],
        },
      })).toEqual({
        kind: 'limits', plan: 'max', credits: null,
        groups: [{ name: null, limits: [
          { id: 'five-hour', windowMinutes: 300, usedPercent: 40, resetsAt: testDate(resets.fiveHour).getTime() },
          { id: 'weekly', windowMinutes: 10_080, usedPercent: 11, resetsAt: testDate(resets.weekly).getTime() },
          { id: 'weekly:fable', scope: 'Fable', windowMinutes: 10_080, usedPercent: 0, resetsAt: null },
        ] }],
      });
      expect(native.getReceivedMessages()).toEqual([]);
      expect(native.getLastOptions()).toMatchObject({ persistSession: false, strictMcpConfig: true });
      expect(native.getLastResponse()!.close).toHaveBeenCalledTimes(1);
    });

    it('tells an account without a plan from a plan it could not read', async () => {
      expect(await readUsage({ rate_limits_available: false, rate_limits: null })).toEqual({ kind: 'no-plan' });
      await expect(readUsage({ rate_limits_available: true, rate_limits: null })).rejects.toThrow('could not read');
      await expect(readUsage(null)).rejects.toThrow();
    });
  });
});
