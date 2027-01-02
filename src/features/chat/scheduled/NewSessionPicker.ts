import { type NewSessionSetup, newSessionSetup } from '@/core/messaging/MailboxFile';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { resolveNewConversationModel } from '@/core/providers/conversationModel';
import { getEnabledProviderForModel } from '@/core/providers/modelRouting';
import { profileSetupFromChat } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProfileSetup } from '@/core/types/Profile';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { PermissionToggle } from '@/features/chat/composer/toolbar/PermissionToggle';
import { profileRow } from '@/features/chat/composer/toolbar/profileRow';
import { compatibleEffort, resolveProfileChoice } from '@/features/chat/session-messaging/sessionOptionResolution';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';
import type { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ProfileRow } from '@/shared/toolbar/types';

/** Store only explicit adjustments alongside a profile so later edits reach future runs. */
export class NewSessionPicker {
  private readonly selector: ModelSelector;
  private readonly permissionToggle: PermissionToggle;
  private readonly effortReturnPoints = new Map<string, string>();

  constructor(
    private readonly el: HTMLElement,
    private readonly host: ChatFeatureHost,
    menus: ToolbarMenuGroup,
    private readonly immediate: () => boolean,
    private setup: NewSessionSetup = readDefaultSetup(host),
    private readonly onChange?: (setup: NewSessionSetup) => void,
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
        if ('profileId' in this.setup && host.profiles.get(this.setup.profileId)) {
          const { profileId, permissionMode } = this.setup;
          const sameProvider = providerId === current.providerId;
          const reasoning = sameProvider && compatibleEffort(host, providerId, model, this.setup.reasoning);
          this.select({
            profileId, provider: providerId, model,
            ...(reasoning && { reasoning }),
            ...(sameProvider && permissionMode && { permissionMode }),
          });
          return;
        }
        // Another provider's mode means nothing to this one.
        this.select(newSessionSetup(providerId === current.providerId ? { ...defaults, permissionMode: current.permissionMode } : defaults));
      },
      onEffortLevelChange: async (reasoning: string) => this.select('profileId' in this.setup ? { ...this.setup, reasoning } : newSessionSetup({ ...this.readChoice(), reasoning })),
      onPermissionModeChange: async (permissionMode: string) => {
        const current = this.readChoice();
        this.select('profileId' in this.setup
          ? { ...this.setup, provider: current.providerId, permissionMode }
          : newSessionSetup({ ...current, permissionMode }));
      },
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
    this.onChange?.(this.value);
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
    try {
      const choice = resolveProfileChoice(host, setup, 'saved')!;
      return { ...choice, permissionMode: setup.permissionMode ?? choice.permissionMode };
    } catch {
      // Keep unavailable choices visible for repair. Saving validates them again.
      return { providerId: setup.provider ?? profile.providerId, model: setup.model ?? profile.model,
        reasoning: setup.reasoning ?? profile.reasoning, permissionMode: setup.permissionMode ?? profile.permissionMode };
    }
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
    const { setup } = this;
    const selected = 'profileId' in setup ? setup : undefined;
    return profileRow(this.host, selected?.profileId, {
      scope: this.immediate() ? 'chat' : 'schedule',
      select: async profile => this.select({ profileId: profile.id }),
      adjusted: !!(selected?.model || selected?.reasoning),
      reset: async profile => {
        const permissionMode = selected?.provider && selected.provider !== profile.providerId
          ? undefined : selected?.permissionMode;
        this.select({ profileId: profile.id, ...(permissionMode && { provider: profile.providerId, permissionMode }) });
      },
    });
  }
}

function readDefaults(host: ChatFeatureHost, providerId: string, model: string): ProfileSetup {
  return profileSetupFromChat(providerId, getChatSettingsSnapshot(host.settings, providerId, model));
}

/** What a new chat would start with. */
export function readDefaultSetup(host: ChatFeatureHost): NewSessionSetup {
  if (host.settings.newChatProfileId) return { profileId: host.settings.newChatProfileId };
  const selection = resolveNewConversationModel(host.settings);
  if (!selection) return { provider: ProviderRegistry.getRegisteredProviderIds()[0], model: '' };
  return newSessionSetup(readDefaults(host, selection.providerId, selection.model));
}
