import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { AgentSkillResources } from '@/composition/AgentSkillResources';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { BUILT_IN_PROVIDER_MODULES } from '@/providers';

describe('AgentSkillResources', () => {
  beforeEach(() => {
    for (const provider of BUILT_IN_PROVIDER_MODULES) {
      ProviderWorkspaceRegistry.register(provider.id, provider.workspace);
    }
  });

  afterEach(async () => {
    await ProviderWorkspaceRegistry.disposeInitialized();
    ProviderWorkspaceRegistry.clear();
  });

  it('visits every view and joins every workspace before reporting publication failures', async () => {
    const { host } = await createProviderHostFixture();
    const seen: string[] = [];
    const closed = new Error('View closed');
    const unavailable = new Error('Workspace unavailable');
    for (const id of ['failed', 'healthy']) {
      ProviderWorkspaceRegistry.register(id, {
        consumesAgentSkills: true,
        initialize: async () => ({
          onAgentSkillsChanged: async () => {
            seen.push(id);
            if (id === 'failed') throw unavailable;
          },
        }),
      });
      await ProviderWorkspaceRegistry.ensureInitialized(host, id);
    }
    const resources = new AgentSkillResources(() => [
      { invalidateProviderResources() { seen.push('first'); throw closed; } },
      { invalidateProviderResources() { seen.push('second'); } },
    ]);
    const result = resources.notifyChanged().catch(error => error);
    expect(resources.getGeneration()).toBe(1);
    const synchronous = seen.slice();
    const error = await result;
    expect(synchronous.slice(0, 2)).toEqual(['first', 'second']);
    expect(seen).toEqual(['first', 'second', 'failed', 'healthy']);
    expect(error).toMatchObject({ errors: [closed, unavailable] });
  });

  it('publishes the new generation synchronously before Codex refresh settles', async () => {
    let finishRefresh!: () => void;
    const refresh = vi.fn().mockReturnValue(new Promise<void>(resolve => {
      finishRefresh = resolve;
    }));
    const { host } = await createProviderHostFixture();
    const codex = BUILT_IN_PROVIDER_MODULES.find(provider => provider.id === 'codex')!;
    ProviderWorkspaceRegistry.register('codex', {
      ...codex.workspace, initialize: async () => ({ onAgentSkillsChanged: refresh }),
    });
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex');
    const invalidateProviderResources = vi.fn();
    const resources = new AgentSkillResources(() => [{ invalidateProviderResources }]);

    const pending = resources.notifyChanged();

    expect(resources.getGeneration()).toBe(1);
    expect(invalidateProviderResources).toHaveBeenCalledWith(
      expect.arrayContaining(['antigravity', 'codex', 'deepseek', 'grok', 'pi', 'opencode']),
      1,
    );
    expect(invalidateProviderResources.mock.calls[0][0]).not.toContain('claude');
    expect(refresh).toHaveBeenCalledTimes(1);

    finishRefresh();
    await expect(pending).resolves.toBeUndefined();
  });

  it('invalidates registered skill consumers without initializing their workspaces', async () => {
    const initialize = vi.fn();
    const onAgentSkillsChanged = vi.fn();
    const { host } = await createProviderHostFixture();
    ProviderWorkspaceRegistry.register('test-skills', {
      consumesAgentSkills: true, initialize: async () => ({ onAgentSkillsChanged }),
    });
    ProviderWorkspaceRegistry.register('test-lazy', { consumesAgentSkills: true, initialize });
    ProviderWorkspaceRegistry.register('test-unrelated', { initialize });
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'test-skills');
    const invalidateProviderResources = vi.fn();
    await new AgentSkillResources(() => [{ invalidateProviderResources }]).notifyChanged();
    const [ids] = invalidateProviderResources.mock.calls[0];
    expect(ids).toContain('test-skills');
    expect(ids).toContain('test-lazy');
    expect(ids).not.toContain('test-unrelated');
    expect(initialize).not.toHaveBeenCalled();
    expect(onAgentSkillsChanged).toHaveBeenCalledTimes(1);
  });
});
