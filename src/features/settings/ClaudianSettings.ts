import type { App, Plugin, SettingDefinitionItem } from 'obsidian';
import { Notice, PluginSettingTab } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderId, ProviderSettingsTabRenderHandle } from '@/core/providers/types';
import type { Profiles } from '@/core/types/Profile';
import type {
  AutoScrollMode,
  ChatViewPlacement,
  ClaudianSettings,
  DualPaneSide,
  SessionAutoArchiveAfter,
} from '@/core/types/settings';
import { SettingsPostCommitError } from '@/core/types/settings';
import { type SkillsSettingsHost, SkillsSettingsTab } from '@/features/agent-skills/SkillsSettingsTab';
import type { FeatureHost } from '@/features/FeatureHost';
import { buildNavMappingText, parseNavMappings } from '@/features/settings/keyboardNavigation';
import { createProfilesSettings, type ProfilesSettings } from '@/features/settings/ProfilesSettings';
import { getAvailableLocales, getLocaleDisplayName, setLocale, t } from '@/i18n/i18n';
import type { Locale } from '@/i18n/types';
import { createProviderIconSvg } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';
import { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';
import { renderEnvironmentSettingsSection } from '@/shared/settings/EnvironmentSettingsSection';
import { frameSettingsGroups } from '@/shared/settings/SettingsGroups';

type SettingsTabId = 'general' | 'providers' | 'profiles' | 'skills';


/** The shared host plus the capabilities of panels this tab renders. */
export type SettingsFeatureHost = FeatureHost & SkillsSettingsHost & { readonly profiles: Profiles };

interface SettingsPanel {
  readonly providers: Map<ProviderId, { phase: 'loading' } | { phase: 'rendered'; handle?: ProviderSettingsTabRenderHandle }>;
  readonly syncProviderEnablement: (providerId: ProviderId) => void;
  titleModel?: { refreshOptions(): void; refit(): void };
  profiles?: ProfilesSettings;
  skills?: SkillsSettingsTab;
  stopEnvironment?: () => void;
}

export class ClaudianSettingTab extends PluginSettingTab {
  private readonly host: SettingsFeatureHost;
  private activeTab: SettingsTabId = 'general';
  private activeProviderTab: ProviderId | null = null;
  private panel: SettingsPanel | null = null;
  // Tab selection and edits survive Obsidian disposing and rebuilding the settings panel.
  private invalidNavigation?: { value: string; error: string };
  private readonly textEdits: DebouncedSettingsWriter<ClaudianSettings>;

  constructor(app: App, plugin: Plugin, host: SettingsFeatureHost) {
    super(app, plugin);
    this.host = host;
    this.textEdits = new DebouncedSettingsWriter(async (mutation) => {
      let promptChanged = false;
      // Compare inside the serialized transaction, then restart only after a changed prompt commits.
      await host.mutateSettings((settings) => {
        const { userName, systemPrompt, mediaFolder } = settings;
        mutation(settings);
        promptChanged = settings.userName !== userName
          || settings.systemPrompt !== systemPrompt
          || settings.mediaFolder !== mediaFolder;
      });
      if (promptChanged) await this.restartServiceForPromptChange();
    }, error => {
      new Notice(error instanceof SettingsPostCommitError
        ? t('settings.refreshFailed')
        : t('settings.saveFailed'));
    });
  }

  openProfiles(pluginId: string): void {
    this.activeTab = 'profiles';
    // Obsidian exposes settings navigation on the desktop app outside its public typings.
    const { setting } = this.app as App & { setting: { open(): void; openTabById(id: string): void } };
    setting.open();
    setting.openTabById(pluginId);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [{
      name: 'Claudian',
      searchable: false,
      render: setting => this.renderSettings(setting.settingEl),
    }];
  }

  private renderSettings(containerEl: HTMLElement): () => void {
    void this.textEdits.flush();
    this.disposePanel();
    containerEl.empty();
    containerEl.addClass('claudian-settings');
    const settingItems = containerEl.parentElement;
    if (settingItems?.classList.contains('setting-items')) {
      settingItems.classList.add('claudian-settings-items');
    }

    setLocale(this.host.settings.locale as Locale);

    const providerTabs = ProviderRegistry.getRegisteredProviderIds();
    const tabIds: SettingsTabId[] = ['general', 'providers', 'profiles', 'skills'];
    const preferredProvider = providerTabs.includes(this.host.settings.settingsProvider)
      ? this.host.settings.settingsProvider
      : providerTabs[0] ?? null;
    if (!this.activeProviderTab || !providerTabs.includes(this.activeProviderTab)) {
      this.activeProviderTab = preferredProvider;
    }

    const tabBar = containerEl.createDiv({ cls: 'claudian-settings-tabs' });
    const tabButtons = new Map<SettingsTabId, HTMLButtonElement>();
    const tabContents = new Map<SettingsTabId, HTMLDivElement>();
    const providersContent = containerEl.createDiv({
      cls: `claudian-settings-tab-content${this.activeTab === 'providers' ? ' claudian-settings-tab-content--active' : ''}`,
    });
    tabContents.set('providers', providersContent);
    const providerTabBar = providersContent.createDiv({
      cls: 'claudian-settings-provider-tabs',
    });
    const providerContentHost = providersContent.createDiv({
      cls: 'claudian-settings-provider-content-host',
    });
    const providerButtons = new Map<ProviderId, HTMLButtonElement>();
    const providerContents = new Map<ProviderId, HTMLDivElement>();
    // Disabled providers keep only their installation card; later sections collapse until enabled.
    const syncProviderEnablement = (providerId: ProviderId): void => {
      providerContents.get(providerId)?.toggleClass(
        'claudian-settings-provider-content--disabled',
        !ProviderRegistry.isEnabled(providerId, this.host.settings),
      );
    };
    const panel: SettingsPanel = { providers: new Map(), syncProviderEnablement };
    this.panel = panel;

    const renderProviderTab = async (providerId: ProviderId): Promise<void> => {
      if (panel !== this.panel || panel.providers.has(providerId)) return;
      const providerContent = providerContents.get(providerId);
      if (!providerContent) return;
      panel.providers.set(providerId, { phase: 'loading' });
      providerContent.empty();
      providerContent.createDiv({
        cls: 'claudian-settings-provider-loading',
        text: t('settings.providerSettings.loading', { provider: ProviderRegistry.getProviderDisplayName(providerId) }),
      });

      try {
        const { settingsTabRenderer: renderer } = await ProviderWorkspaceRegistry.ensureInitialized(
          this.host.providerHost, providerId,
        );
        if (panel !== this.panel) return;
        providerContent.empty();
        if (!renderer) {
          panel.providers.set(providerId, { phase: 'rendered' });
          providerContent.createDiv({ text: t('settings.providerSettings.unavailable') });
          return;
        }
        const handle = renderer.render(providerContent, {
          plugin: this.host.providerHost,
          textEdits: this.textEdits,
          notifyProviderModelOptionsChanged: (changedProviderId) => {
            this.notifyProviderModelOptionsChanged(changedProviderId);
          },
        });
        panel.providers.set(providerId, { phase: 'rendered', handle: handle ?? undefined });
        frameSettingsGroups(providerContent);
        syncProviderEnablement(providerId);
      } catch (error) {
        if (panel !== this.panel) return;
        panel.providers.delete(providerId);
        providerContent.empty();
        providerContent.createDiv({
          cls: 'claudian-setting-validation claudian-setting-validation-error',
          text: error instanceof Error
            ? t('settings.providerSettings.loadFailed', { message: error.message })
            : t('settings.providerSettings.unavailable'),
        });
      }
    };

    for (const id of tabIds) {
      const label = t(`settings.tabs.${id}`);
      const button = tabBar.createEl('button', {
        cls: `claudian-settings-tab${id === this.activeTab ? ' claudian-settings-tab--active' : ''}`,
        text: label,
        attr: { type: 'button' },
      });
      button.addEventListener('click', () => {
        void this.textEdits.flush();
        panel.skills?.flush();
        this.activeTab = id;
        for (const tabId of tabIds) {
          tabButtons.get(tabId)?.toggleClass('claudian-settings-tab--active', tabId === id);
          tabContents.get(tabId)?.toggleClass('claudian-settings-tab-content--active', tabId === id);
        }
        if (id === 'general') panel.titleModel?.refit();
        if (id === 'providers' && this.activeProviderTab) {
          void renderProviderTab(this.activeProviderTab);
        }
        if (id === 'profiles') panel.profiles?.render();
        if (id === 'skills') renderSkillsTab();
      });
      tabButtons.set(id, button);
    }

    for (const id of tabIds.filter(id => id !== 'providers')) {
      const content = containerEl.createDiv({
        cls: `claudian-settings-tab-content claudian-settings-${id}${id === this.activeTab ? ' claudian-settings-tab-content--active' : ''}`,
      });
      tabContents.set(id, content);
    }

    panel.stopEnvironment = this.renderGeneralTab(tabContents.get('general')!);
    frameSettingsGroups(tabContents.get('general')!);

    // Rendered on each activation, since profiles can also be added from the chat toolbar.
    panel.profiles = createProfilesSettings(tabContents.get('profiles')!, this.host);

    // Rendered on first activation so opening settings never touches skill folders.
    const renderSkillsTab = (): void => {
      if (panel !== this.panel || panel.skills) return;
      panel.skills = new SkillsSettingsTab(
        tabContents.get('skills')!,
        this.app,
        this.host.storage.getAdapter(),
        this.host,
        this.textEdits,
      );
    };
    if (this.activeTab === 'profiles') panel.profiles.render();
    if (this.activeTab === 'skills') renderSkillsTab();

    for (const providerId of providerTabs) {
      const content = providerContentHost.createDiv({
        cls: `claudian-settings-provider-content${providerId === this.activeProviderTab ? ' claudian-settings-provider-content--active' : ''}`,
      });
      providerContents.set(providerId, content);
      const providerName = ProviderRegistry.getProviderDisplayName(providerId);
      const providerIcon = ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.();
      // A tab shows its provider's icon; the name stays its accessible name and hover tooltip.
      const button = providerTabBar.createEl('button', {
        attr: { 'aria-label': providerName, 'data-provider': providerId, type: 'button' },
        cls: `claudian-settings-provider-tab${providerIcon ? ' claudian-settings-provider-tab--icon' : ''}${providerId === this.activeProviderTab ? ' claudian-settings-provider-tab--active' : ''}`,
        ...(providerIcon ? {} : { text: providerName }),
      });
      if (providerIcon) {
        createProviderIconSvg(providerIcon, { className: 'claudian-settings-provider-icon', dataProvider: providerId, parent: button });
      }
      button.addEventListener('click', () => {
        this.activeProviderTab = providerId;
        for (const candidate of providerTabs) {
          providerButtons.get(candidate)?.toggleClass(
            'claudian-settings-provider-tab--active',
            candidate === providerId,
          );
          providerContents.get(candidate)?.toggleClass(
            'claudian-settings-provider-content--active',
            candidate === providerId,
          );
        }
        void renderProviderTab(providerId);
      });
      providerButtons.set(providerId, button);
    }

    if (this.activeTab === 'providers' && this.activeProviderTab) {
      void renderProviderTab(this.activeProviderTab);
    }

    return () => {
      if (panel !== this.panel) return;
      void this.textEdits.flush();
      settingItems?.classList.remove('claudian-settings-items');
      this.disposePanel();
    };
  }

  private renderGeneralTab(container: HTMLElement): () => void {
    const textDraft = this.textEdits.projectDraft(this.host.settings);
    new AccessibleSetting(container)
      .setName(t('settings.language.name'))
      .setDesc(t('settings.language.desc'))
      .addDropdown((dropdown) => {
        const locales = getAvailableLocales();
        for (const locale of locales) {
          dropdown.addOption(locale, getLocaleDisplayName(locale));
        }
        dropdown
          .setValue(this.host.settings.locale)
          .onChange(async (value) => {
            const locale = value as Locale;
            if (!setLocale(locale)) {
              dropdown.setValue(this.host.settings.locale);
              return;
            }
            try {
              await this.host.mutateSettings((settings) => {
                settings.locale = locale;
              });
            } finally {
              const committedLocale = this.host.settings.locale;
              setLocale(committedLocale as Locale);
              dropdown.setValue(committedLocale);
            }
            this.update();
          });
      });

    // --- Display ---

    new AccessibleSetting(container).setName(t('settings.display')).setHeading();

    new AccessibleSetting(container)
      .setName(t('settings.chatViewPlacement.name'))
      .setDesc(t('settings.chatViewPlacement.desc'))
      .addDropdown((dropdown) => {
        dropdown
          .addOption('right-sidebar', t('settings.chatViewPlacement.rightSidebar'))
          .addOption('left-sidebar', t('settings.chatViewPlacement.leftSidebar'))
          .addOption('main-tab', t('settings.chatViewPlacement.mainTab'));
        bindCommittedControl(dropdown, () => this.host.settings.chatViewPlacement, async value => {
            await this.host.mutateSettings(settings => { settings.chatViewPlacement = value as ChatViewPlacement; });
          });
      });

    new AccessibleSetting(container)
      .setName(t('settings.chatFontScale.name'))
      .setDesc(t('settings.chatFontScale.desc'))
      .addSlider((slider) => {
        // Percentages of the note font size; the slider commits on release.
        slider.setLimits(80, 120, 5).setDynamicTooltip();
        bindCommittedControl(slider, () => this.host.settings.chatFontScale, async value => {
          await this.host.mutateSettings(settings => { settings.chatFontScale = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.colorBlindFriendlyColors.name'))
      .setDesc(t('settings.colorBlindFriendlyColors.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.colorBlindFriendlyColors, async value => {
          await this.host.mutateSettings(settings => { settings.colorBlindFriendlyColors = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.enableZenMode.name'))
      .setDesc(t('settings.enableZenMode.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.enableZenMode, async value => {
          await this.host.mutateSettings(settings => { settings.enableZenMode = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.enableDualPane.name'))
      .setDesc(t('settings.enableDualPane.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.enableDualPane ?? true, async value => {
          await this.host.mutateSettings(settings => { settings.enableDualPane = value; });
        }, () => this.update());
      });

    if (this.host.settings.enableDualPane ?? true) {
      new AccessibleSetting(container)
        .setName(t('settings.dualPaneSide.name'))
        .setDesc(t('settings.dualPaneSide.desc'))
        .addDropdown((dropdown) => {
          dropdown
            .addOption('left', t('settings.dualPaneSide.left'))
            .addOption('right', t('settings.dualPaneSide.right'));
          bindCommittedControl(dropdown, () => this.host.settings.dualPaneSide ?? 'right', async value => {
            await this.host.mutateSettings(settings => { settings.dualPaneSide = value as DualPaneSide; });
          });
        });

    }

    new AccessibleSetting(container)
      .setName(t('settings.restoreTabsOnStartup.name'))
      .setDesc(t('settings.restoreTabsOnStartup.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.restoreTabsOnStartup, async value => {
          await this.host.mutateSettings(settings => { settings.restoreTabsOnStartup = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.showTabTitlesByDefault.name'))
      .setDesc(t('settings.showTabTitlesByDefault.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.showTabTitlesByDefault, async value => {
          await this.host.mutateSettings(settings => { settings.showTabTitlesByDefault = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.autoScrollMode.name'))
      .setDesc(t('settings.autoScrollMode.desc'))
      .addDropdown((dropdown) => {
        dropdown
          .addOption('off', t('settings.autoScrollMode.off'))
          .addOption('prompt', t('settings.autoScrollMode.prompt'))
          .addOption('always', t('settings.autoScrollMode.always'));
        bindCommittedControl(dropdown, () => this.host.settings.autoScrollMode, async value => {
          await this.host.mutateSettings(settings => { settings.autoScrollMode = value as AutoScrollMode; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.enableFlavorTexts.name'))
      .setDesc(t('settings.enableFlavorTexts.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.enableFlavorTexts ?? true, async value => {
          await this.host.mutateSettings(settings => { settings.enableFlavorTexts = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.deferMathRenderingDuringStreaming.name'))
      .setDesc(t('settings.deferMathRenderingDuringStreaming.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.deferMathRenderingDuringStreaming ?? true, async value => {
          await this.host.mutateSettings(settings => { settings.deferMathRenderingDuringStreaming = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.enableWidgets.name'))
      .setDesc(t('settings.enableWidgets.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.enableWidgets ?? true, async value => {
          await this.host.mutateSettings(settings => { settings.enableWidgets = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.expandFileEditsByDefault.name'))
      .setDesc(t('settings.expandFileEditsByDefault.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.expandFileEditsByDefault ?? false, async value => {
          await this.host.mutateSettings(settings => { settings.expandFileEditsByDefault = value; });
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.pluginRenderedFenceLanguages.name'))
      .setDesc(t('settings.pluginRenderedFenceLanguages.desc'))
      .setClass('claudian-settings-textarea')
      .addTextArea((text) => {
        text
          .setValue(textDraft.pluginRenderedFenceLanguages.join('\n'))
          .onChange((value) => {
            this.textEdits.schedule('pluginRenderedFenceLanguages', (settings) => {
              settings.pluginRenderedFenceLanguages = value
                .split(/\r?\n/)
                .map((entry) => entry.trim())
                .filter((entry) => entry.length > 0);
            });
          });
        text.inputEl.addEventListener('blur', () => { void this.textEdits.flush(); });
        text.inputEl.rows = 3;
        text.inputEl.cols = 30;
      });

    // --- Conversations ---

    new AccessibleSetting(container).setName(t('settings.conversations')).setHeading();

    new AccessibleSetting(container)
      .setName(t('settings.autoTitle.name'))
      .setDesc(t('settings.autoTitle.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.enableAutoTitleGeneration, async value => {
          await this.host.mutateSettings(settings => { settings.enableAutoTitleGeneration = value; });
        }, () => this.update());
      });

    if (this.host.settings.enableAutoTitleGeneration) {
      new AccessibleSetting(container)
        .setName(t('settings.titleLanguage.name'))
        .setDesc(t('settings.titleLanguage.desc'))
        .addDropdown((dropdown) => {
          dropdown.addOption('', t('settings.titleLanguage.followInterface'));
          for (const locale of getAvailableLocales()) {
            dropdown.addOption(locale, getLocaleDisplayName(locale));
          }
          bindCommittedControl(dropdown, () => this.host.settings.titleGenerationLocale || '', async value => {
            await this.host.mutateSettings(settings => { settings.titleGenerationLocale = value; });
          });
        });

      new AccessibleSetting(container)
        .setName(t('settings.titleModel.name'))
        .setDesc(t('settings.titleModel.desc'))
        .addDropdown((dropdown) => {
          dropdown.selectEl.setAttribute('aria-label', t('settings.titleModel.name'));
          const warning = dropdown.selectEl.parentElement!.createDiv();
          warning.className = 'claudian-setting-validation claudian-setting-validation-warning';
          warning.setAttribute('role', 'status');
          warning.setAttribute('aria-live', 'polite');
          warning.textContent = t('settings.titleModel.unavailableWarning');
          dropdown.selectEl.insertAdjacentElement('afterend', warning);
          const refreshOptions = (): void => {
            dropdown.selectEl.replaceChildren();
            dropdown.addOption('', t('settings.titleModel.select'));
            dropdown.selectEl.options[0].disabled = true;
            dropdown.selectEl.required = true;

            const settingsBag = this.host.settings as unknown as Record<string, unknown>;
            warning.hidden = ProviderRegistry.resolveTitleGenerationSelection(settingsBag) !== null;
            for (const model of ProviderRegistry.getTitleGenerationModelOptions(settingsBag)) {
              dropdown.addOption(model.value, model.label);
            }
            const selected = this.host.settings.titleGenerationModel;
            if (selected && !Array.from(dropdown.selectEl.options).some(option => option.value === selected)) {
              dropdown.addOption(selected, `Unavailable: ${selected}`);
              dropdown.selectEl.options[dropdown.selectEl.options.length - 1].disabled = true;
            }
            dropdown.setValue(this.host.settings.titleGenerationModel || '');
          };

          if (this.panel) {
            this.panel.titleModel = {
              refreshOptions,
              // Obsidian measures a hidden dropdown at zero width. Reapply its current value once visible.
              refit: () => { dropdown.setValue(dropdown.getValue()); },
            };
          }
          refreshOptions();
          bindCommittedControl(dropdown, () => this.host.settings.titleGenerationModel || '', async value => {
            await this.host.mutateSettings(settings => {
              ProviderSettingsCoordinator.applyTitleGenerationModelSelection(settings, value);
            });
          }, refreshOptions);
        });
    }

    new AccessibleSetting(container)
      .setName(t('settings.sessionAutoArchiveAfter.name'))
      .setDesc(createFragment((fragment) => {
        fragment.append(
          t('settings.sessionAutoArchiveAfter.desc'),
          createEl('br'),
          t('settings.sessionAutoArchiveAfter.multiSelectHint'),
        );
      }))
      .addDropdown((dropdown) => {
        dropdown
          .addOption('off', t('settings.sessionAutoArchiveAfter.off'))
          .addOption('7d', t('settings.sessionAutoArchiveAfter.days7'))
          .addOption('14d', t('settings.sessionAutoArchiveAfter.days14'))
          .addOption('30d', t('settings.sessionAutoArchiveAfter.days30'));
          bindCommittedControl(dropdown, () => this.host.settings.sessionAutoArchiveAfter ?? 'off', async value => {
            await this.host.mutateSettings(settings => { settings.sessionAutoArchiveAfter = value as SessionAutoArchiveAfter; });
          });
      });

    new AccessibleSetting(container)
      .setName(t('settings.sessionAutoArchiveProjectSessions.name'))
      .setDesc(t('settings.sessionAutoArchiveProjectSessions.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.sessionAutoArchiveProjectSessions === true, async value => {
          await this.host.mutateSettings(settings => { settings.sessionAutoArchiveProjectSessions = value; });
        });
      });

    // --- Content ---

    new AccessibleSetting(container).setName(t('settings.content')).setHeading();

    new AccessibleSetting(container)
      .setName(t('settings.userName.name'))
      .setDesc(t('settings.userName.desc'))
      .addText((text) => {
        text
          .setPlaceholder(t('settings.userName.name'))
          .setValue(textDraft.userName)
          .onChange((value) => {
            this.textEdits.schedule('userName', (settings) => {
              settings.userName = value;
            });
          });
        text.inputEl.addEventListener('blur', () => {
          void this.textEdits.flush();
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.systemPrompt.name'))
      .setDesc(t('settings.systemPrompt.desc'))
      .setClass('claudian-settings-textarea')
      .addTextArea((text) => {
        text
          .setPlaceholder(t('settings.systemPrompt.name'))
          .setValue(textDraft.systemPrompt)
          .onChange((value) => {
            this.textEdits.schedule('systemPrompt', (settings) => {
              settings.systemPrompt = value;
            });
          });
        text.inputEl.rows = 6;
        text.inputEl.cols = 50;
        text.inputEl.addEventListener('blur', () => {
          void this.textEdits.flush();
        });
      });

    new AccessibleSetting(container)
      .setName(t('settings.excludedTags.name'))
      .setDesc(t('settings.excludedTags.desc'))
      .setClass('claudian-settings-textarea')
      .addTextArea((text) => {
        text
          .setPlaceholder('System\nprivate\ndraft')
          .setValue(textDraft.excludedTags.join('\n'))
          .onChange((value) => {
            this.textEdits.schedule('excludedTags', (settings) => {
              settings.excludedTags = value
                .split(/\r?\n/)
                .map((entry) => entry.trim().replace(/^#/, ''))
                .filter((entry) => entry.length > 0);
            });
          });
        text.inputEl.addEventListener('blur', () => { void this.textEdits.flush(); });
        text.inputEl.rows = 4;
        text.inputEl.cols = 30;
      });

    new AccessibleSetting(container)
      .setName(t('settings.mediaFolder.name'))
      .setDesc(t('settings.mediaFolder.desc'))
      .addText((text) => {
        text
          .setPlaceholder('Attachments')
          .setValue(textDraft.mediaFolder)
          .onChange((value) => {
            this.textEdits.schedule('mediaFolder', (settings) => {
              settings.mediaFolder = value.trim();
            });
          });
        text.inputEl.addClass('claudian-settings-media-input');
        text.inputEl.addEventListener('blur', () => {
          void this.textEdits.flush();
        });
      });

    // --- Input ---

    new AccessibleSetting(container).setName(t('settings.input')).setHeading();

    const sendKeySetting = new AccessibleSetting(container)
      .setName(t('settings.requireCommandOrControlEnterToSend.name'));
    // The description lists the committed mode's keys; steer is always the send key plus one modifier.
    const renderSendKeyDesc = (): void => {
      sendKeySetting.setDesc(t(this.host.settings.requireCommandOrControlEnterToSend
        ? 'settings.requireCommandOrControlEnterToSend.descWhenRequired'
        : 'settings.requireCommandOrControlEnterToSend.descByDefault'));
    };
    renderSendKeyDesc();
    sendKeySetting.addToggle((toggle) => {
      bindCommittedControl(toggle, () => this.host.settings.requireCommandOrControlEnterToSend ?? false, async value => {
        await this.host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = value; });
      }, renderSendKeyDesc);
    });

    new AccessibleSetting(container)
      .setName(t('settings.navMappings.name'))
      .setDesc(t('settings.navMappings.desc'))
      .setClass('claudian-settings-textarea')
      .addTextArea((text) => {
        const initial = this.invalidNavigation?.value ?? buildNavMappingText(textDraft.keyboardNavigation);
        text.setPlaceholder(initial).setValue(initial).onChange(value => {
          const { settings: bindings, error } = parseNavMappings(value);
          if (!bindings) {
            this.invalidNavigation = { value, error };
            this.textEdits.discard('keyboardNavigation');
            return;
          }
          this.invalidNavigation = undefined;
          this.textEdits.schedule('keyboardNavigation', settings => {
            settings.keyboardNavigation.scrollUpKey = bindings.scrollUp;
            settings.keyboardNavigation.scrollDownKey = bindings.scrollDown;
            settings.keyboardNavigation.focusInputKey = bindings.focusInput;
          });
        });
        text.inputEl.rows = 3;
        text.inputEl.addEventListener('blur', () => {
          if (this.invalidNavigation) {
            new Notice(`${t('common.error')}: ${this.invalidNavigation.error}`);
            this.invalidNavigation = undefined;
            text.setValue(buildNavMappingText(this.textEdits.projectDraft(this.host.settings).keyboardNavigation));
            return;
          }
          const submitted = text.inputEl.value;
          void this.textEdits.flush().then(saved => {
            if (saved && text.inputEl.value === submitted) {
              text.setValue(buildNavMappingText(this.host.settings.keyboardNavigation));
            }
          });
        });
      });

    // --- Environment ---

    const stopEnvironment = renderEnvironmentSettingsSection({
      container,
      textEdits: this.textEdits,
      plugin: this.host.providerHost,
      scope: 'shared',
      heading: t('settings.environment'),
      name: t('settings.sharedEnvironment.name'),
      desc: t('settings.sharedEnvironment.desc'),
      placeholder: 'PATH=/opt/homebrew/bin:/usr/local/bin\nHTTPS_PROXY=http://proxy.example.com:8080\nSSL_CERT_FILE=/path/to/cert.pem',
    });

    // --- Advanced ---

    new AccessibleSetting(container).setName(t('settings.advanced')).setHeading();

    new AccessibleSetting(container)
      .setName(t('settings.allowPluginAPIActions.name'))
      .setDesc(t('settings.allowPluginAPIActions.desc'))
      .addToggle((toggle) => {
        bindCommittedControl(toggle, () => this.host.settings.allowPluginAPIActions, async value => {
          await this.host.mutateSettings(settings => { settings.allowPluginAPIActions = value; });
        });
      });
    return stopEnvironment;
  }

  private disposePanel(): void {
    const panel = this.panel;
    if (!panel) return;
    this.panel = null;
    for (const provider of panel.providers.values()) {
      if (provider.phase === 'rendered') provider.handle?.dispose();
    }
    panel.stopEnvironment?.();
    panel.profiles?.dispose();
    panel.skills?.dispose();
  }

  refreshModelOptions(): void {
    if (!this.panel) return;
    for (const provider of this.panel.providers.values()) {
      if (provider.phase === 'rendered') provider.handle?.refresh();
    }
    this.panel.titleModel?.refreshOptions();
  }

  private notifyProviderModelOptionsChanged(providerId: ProviderId): void {
    this.host.notifyProviderChatOptionsChanged(providerId);
    this.panel?.syncProviderEnablement(providerId);
    this.panel?.titleModel?.refreshOptions();
  }

  private async restartServiceForPromptChange(): Promise<void> {
    try {
      await this.host.providerHost.runProviderExecutionTransition(
        ProviderRegistry.getRegisteredProviderIds(),
        async () => undefined,
      );
    } catch {
      // Changes will apply when the next provider execution starts.
    }
  }
}
