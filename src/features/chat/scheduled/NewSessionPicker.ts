import { Notice } from 'obsidian';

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
import { profiledSessionSetup, resolveProfileChoice } from '@/features/chat/session-messaging/sessionOptionResolution';
import { UNRESOLVED_CAPABILITIES, UNRESOLVED_UI } from '@/features/chat/sessions/sessionSettings';
import { t } from '@/i18n/i18n';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';
import type { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ProfileRow } from '@/shared/toolbar/types';

/** Store only explicit adjustments alongside a profile so later edits reach future runs. */
export class NewSessionPicker {
  private displayed: ProfileSetup | null = null;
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
      getUIConfig: () => {
        const provider = this.provider;
        return {
          ...(provider ? ProviderRegistry.getChatUIConfig(provider) : UNRESOLVED_UI),
          getModelOptions: () => getProviderPickerModelOptions(() => host.settings),
        };
      },
      getCapabilities: () => {
        const provider = this.provider;
        return provider ? ProviderRegistry.getCapabilities(provider) : UNRESOLVED_CAPABILITIES;
      },
      getEffortReturnPoints: () => this.effortReturnPoints,
      onModelChange: async (model: string) => {
        const providerId = getEnabledProviderForModel(model, host.settings);
        if (!providerId) throw new Error(`Model "${model}" is unavailable`);
        if ('profileId' in this.setup && host.profiles.get(this.setup.profileId)) {
          this.select(profiledSessionSetup(host, this.setup, { profileId: this.setup.profileId, provider: providerId, model }));
          return;
        }
        const defaults = readDefaults(host, providerId, model);
        const current = this.readChoice();
        this.select(newSessionSetup(providerId === current?.providerId ? { ...defaults, permissionMode: current.permissionMode } : defaults));
      },
      onEffortLevelChange: async (reasoning: string) => this.adjust({ reasoning }),
      onPermissionModeChange: async (permissionMode: string) => this.adjust({ permissionMode }),
    };
    this.selector = new ModelSelector(el, callbacks, menus);
    this.permissionToggle = new PermissionToggle(el, callbacks, menus);
    this.present();
  }

  private adjust(change: { reasoning: string } | { permissionMode: string }): void {
    const current = this.readChoice();
    if (!current) return;
    this.select('profileId' in this.setup
      ? profiledSessionSetup(this.host, this.setup, { ...this.setup, provider: current.providerId, ...change })
      : newSessionSetup({ ...current, ...change }));
  }

  /** A synced profile can refer to a provider this installation does not have. */
  get provider(): string | undefined {
    const { setup, host } = this;
    let id = setup.provider;
    if ('profileId' in setup) {
      const profile = host.profiles.get(setup.profileId);
      if (!profile) return undefined;
      id ??= profile.providerId;
    }
    return id && ProviderRegistry.getRegisteredProviderIds().includes(id) ? id : undefined;
  }

  /** A profile, or the choices as shown, which replace saved ones that are missing or no longer offered. */
  get value(): NewSessionSetup {
    if ('profileId' in this.setup || !this.provider) return this.setup;
    return newSessionSetup(profileSetupFromChat(this.setup.provider, this.readSettings()));
  }

  /** Pin the reviewed settings across asynchronous delivery. Future runs keep their profile reference. */
  forImmediateSend(): NewSessionSetup | null {
    const { setup, displayed } = this;
    if (!('profileId' in setup)) return this.value;
    let current: ProfileSetup;
    try {
      current = this.resolveChoice(setup);
    } catch {
      this.present();
      new Notice(t('chat.inbox.sendFailed'));
      return null;
    }
    if (!displayed || current.providerId !== displayed.providerId || current.model !== displayed.model
      || current.reasoning !== displayed.reasoning || current.permissionMode !== displayed.permissionMode) {
      this.present();
      new Notice(t('chat.inbox.setupChanged'));
      return null;
    }
    // Pending profile effort is a display hint, not a validated override for the session tool.
    const snapshot = this.snapshot(current);
    return { profileId: setup.profileId, ...newSessionSetup({ ...current, reasoning: snapshot.reasoning }) };
  }

  private select(setup: NewSessionSetup): void {
    this.setup = setup;
    this.onChange?.(this.value);
    this.present();
  }

  private present(): void {
    this.displayed = this.readChoice();
    this.el.dataset.provider = this.provider ?? '';
    this.selector.updateDisplay();
    this.permissionToggle.updateDisplay();
  }

  private resolveChoice(setup: Extract<NewSessionSetup, { profileId: string }>): ProfileSetup {
    const choice = resolveProfileChoice(this.host, setup, 'saved')!;
    return { ...choice, permissionMode: setup.permissionMode ?? choice.permissionMode };
  }

  /** What the session starts with; a profile's own setup when one is chosen. */
  private readChoice(): ProfileSetup | null {
    if (!this.provider) return null;
    const { setup, host } = this;
    if (!('profileId' in setup)) {
      const { provider, model, reasoning, permissionMode } = setup;
      return { providerId: provider, model, reasoning: reasoning ?? null, permissionMode: permissionMode ?? null };
    }
    const profile = host.profiles.get(setup.profileId);
    if (!profile) return null;
    try {
      return this.resolveChoice(setup);
    } catch {
      // Keep unavailable choices visible for repair. Saving validates them again.
      return { providerId: setup.provider ?? profile.providerId, model: setup.model ?? profile.model,
        reasoning: setup.reasoning ?? profile.reasoning, permissionMode: setup.permissionMode ?? profile.permissionMode };
    }
  }

  private readSettings() {
    const choice = this.readChoice();
    if (!choice) return { ...this.host.settings, model: '', modelUnavailable: true, reasoning: null, permissionMode: '', serviceTier: 'default' };
    const snapshot = this.snapshot(choice);
    // An unavailable model stays visible as such instead of showing another one. Effort options may not have loaded yet.
    return { ...snapshot, model: choice.model, reasoning: snapshot.reasoning ?? choice.reasoning };
  }

  private snapshot({ providerId, model, reasoning, permissionMode }: ProfileSetup) {
    return getChatSettingsSnapshot(this.host.settings, providerId, model, {
      selectedReasoning: reasoning ?? undefined, selectedPermissionMode: permissionMode ?? undefined,
    });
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
