import { createProviderHostFixture, type ProviderHostFixtureOptions } from '@test/helpers/providerRuntimeHost';

import { ProfileService } from '@/app/profiles/ProfileService';
import { ProfileStore } from '@/app/profiles/ProfileStore';
import { AgentSkillResources } from '@/composition/AgentSkillResources';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { FeatureHost } from '@/features/FeatureHost';
import type { SettingsFeatureHost } from '@/features/settings/ClaudianSettings';

export interface FeatureHostFixtureOptions extends Omit<ProviderHostFixtureOptions, 'overrides'> {
  providerOverrides?: ProviderHostFixtureOptions['overrides'];
  overrides?: Partial<FeatureHost>;
}

/** Feature-neutral host; chat fixtures add their capabilities over this same set of owners. */
export async function createFeatureHostFixture({ providerOverrides, overrides, ...options }: FeatureHostFixtureOptions = {}) {
  const fixture = await createProviderHostFixture({ ...options, overrides: providerOverrides });
  const providerHost = fixture.host;
  const agentSkills = new AgentSkillResources(() => []);
  const host: SettingsFeatureHost = {
    profiles: new ProfileService([], new ProfileStore(fixture.vault.files), fixture.coordinator),
    app: providerHost.app, providerHost, settings: fixture.settings, storage: fixture.storage,
    mutateSettings: fixture.coordinator.mutate.bind(fixture.coordinator),
    getActiveEnvironmentVariables: id => fixture.getActiveEnvironmentVariables(id ?? ProviderRegistry.resolveSettingsProviderId(fixture.settings)),
    notifyAgentSkillsChanged: () => agentSkills.notifyChanged(),
    notifyProviderChatOptionsChanged: id => providerHost.notifyProviderChatOptionsChanged(id),
    getActiveModelSelection: () => null,
    ...overrides,
  };
  return { ...fixture, host, providerHost, agentSkills };
}
