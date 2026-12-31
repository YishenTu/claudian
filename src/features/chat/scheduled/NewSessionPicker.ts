import { type NewSessionSetup, newSessionSetup } from '@/core/messaging/MailboxFile';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { resolveNewConversationModel } from '@/core/providers/conversationModel';
import { getEnabledProviderForModel } from '@/core/providers/modelRouting';
import { profileSetupFromChat, resolveProfile } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProfileSetup } from '@/core/types/Profile';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { PermissionToggle } from '@/features/chat/composer/toolbar/PermissionToggle';
import { t } from '@/i18n/i18n';
import { ProfileEditor } from '@/shared/profiles/ProfileEditor';
import { describeProfile, profileModels } from '@/shared/profiles/profileOptions';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';
import type { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ProfileRow } from '@/shared/toolbar/types';

/**
 * The chat's model picker and permission control for a session that starts later. They hold either a profile or a
 * model with its effort and permission mode, and changing one of these leaves the profile. Nothing here changes the
 * user's defaults.
 */
export class NewSessionPicker {
  private readonly selector: ModelSelector;
  private readonly permissionToggle: PermissionToggle;
  private readonly effortReturnPoints = new Map<string, string>();

  constructor(
    private readonly el: HTMLElement,
    private readonly host: ChatFeatureHost,
    menus: ToolbarMenuGroup,
    private setup: NewSessionSetup = readDefaultSetup(host),
    private readonly onChange?: () => void,
  ) {
    const callbacks = {
      getProfileRow: () => this.readProfileRow(),
      getSettings: () => this.readSettings(),
      getUIConfig: () => ({
        ...ProviderRegistry.getChatUIConfig(this.readChoice().providerId),
        getModelOptions: () => getProviderPickerModelOptions(() => host.settings),
      }),
      getCapabilities: () => ProviderRegistry.getCapabilities(this.readChoice().providerId),
      getEffortReturnPoints: () => this.effortReturnPoints,
      onModelChange: async (model: string) => {
        const providerId = getEnabledProviderForModel(model, host.settings);
        if (!providerId) throw new Error(`Model "${model}" is unavailable`);
        const defaults = readDefaults(host, providerId, model);
        const current = this.readChoice();
        // Another provider's mode means nothing to this one.
        this.select(newSessionSetup(providerId === current.providerId ? { ...defaults, permissionMode: current.permissionMode } : defaults));
      },
      onEffortLevelChange: async (reasoning: string) => this.select(newSessionSetup({ ...this.readChoice(), reasoning })),
      onPermissionModeChange: async (permissionMode: string) => this.select(newSessionSetup({ ...this.readChoice(), permissionMode })),
    };
    this.selector = new ModelSelector(el, callbacks, menus);
    this.permissionToggle = new PermissionToggle(el, callbacks, menus);
    this.present();
  }

  /** A profile, or the choices as shown, which replace saved ones that are missing or no longer offered. */
  get value(): NewSessionSetup {
    if ('profileId' in this.setup) return this.setup;
    return newSessionSetup(profileSetupFromChat(this.setup.provider, this.readSettings()));
  }

  private select(setup: NewSessionSetup): void {
    this.setup = setup;
    this.onChange?.();
    this.present();
  }

  private present(): void {
    this.el.dataset.provider = this.readChoice().providerId;
    this.selector.updateDisplay();
    this.permissionToggle.updateDisplay();
  }

  /** What the session starts with; a profile's own setup when one is chosen. */
  private readChoice(): ProfileSetup {
    const { setup, host } = this;
    if (!('profileId' in setup)) {
      const { provider, model, reasoning, permissionMode } = setup;
      return { providerId: provider, model, reasoning: reasoning ?? null, permissionMode: permissionMode ?? null };
    }
    const profile = host.profiles.get(setup.profileId);
    // Any id that is no model, so the button says its model is unavailable.
    if (!profile) {
      return { providerId: ProviderRegistry.getRegisteredProviderIds()[0], model: setup.profileId, reasoning: null, permissionMode: null };
    }
    const result = resolveProfile(host.settings, profile);
    return result.status === 'available' ? result.setup : profile;
  }

  private readSettings() {
    const { providerId, model, reasoning, permissionMode } = this.readChoice();
    const snapshot = getChatSettingsSnapshot(this.host.settings, providerId, model, {
      selectedReasoning: reasoning ?? undefined, selectedPermissionMode: permissionMode ?? undefined,
    });
    // An unavailable model stays visible as such instead of showing another one. Effort options may not have loaded yet.
    return { ...snapshot, model, reasoning: snapshot.reasoning ?? reasoning };
  }

  private readProfileRow(): ProfileRow | null {
    const { host, setup } = this;
    const profiles = host.profiles.list();
    const current = 'profileId' in setup
      ? host.profiles.get(setup.profileId) ?? { id: setup.profileId, name: t('chat.scheduled.unavailable') }
      : null;
    if (!profiles.length && !current) return null;
    return {
      current,
      options: () => {
        const models = profileModels(host.settings);
        return profiles.map((profile) => {
          const { icon, detail, setup: usable } = describeProfile(host.settings, profile, models);
          return { id: profile.id, name: profile.name, providerId: profile.providerId, icon, detail, disabled: !usable };
        });
      },
      select: async id => this.select(id ? { profileId: id } : newSessionSetup(this.readChoice())),
      add: () => {
        const { providerId } = this.readChoice();
        new ProfileEditor(host, profileSetupFromChat(providerId, this.readSettings()), () => this.present()).open();
      },
      manage: () => host.openSettings('profiles'),
    };
  }
}

function readDefaults(host: ChatFeatureHost, providerId: string, model: string): ProfileSetup {
  return profileSetupFromChat(providerId, getChatSettingsSnapshot(host.settings, providerId, model));
}

/** What a new chat would start with. */
export function readDefaultSetup(host: ChatFeatureHost): NewSessionSetup {
  const selection = resolveNewConversationModel(host.settings);
  if (!selection) return { provider: ProviderRegistry.getRegisteredProviderIds()[0], model: '' };
  return newSessionSetup(readDefaults(host, selection.providerId, selection.model));
}
