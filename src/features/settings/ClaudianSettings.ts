import type { App, Plugin, SettingDefinitionItem } from 'obsidian';
import { normalizePath, Notice, PluginSettingTab } from 'obsidian';

import { DEFAULT_TASK_FOLDER_LOCATION, normalizeTaskFolderLocation } from '@/core/path/taskFolderLocation';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderId, ProviderSettingsTabRenderHandle } from '@/core/providers/types';
import type { Profiles } from '@/core/types/Profile';
import type { ClaudianSettings } from '@/core/types/settings';
import { SettingsPostCommitError } from '@/core/types/settings';
import { type SkillsSettingsHost, SkillsSettingsTab } from '@/features/agent-skills/SkillsSettingsTab';
import type { FeatureHost } from '@/features/FeatureHost';
import type { DisplayOption } from '@/features/settings/displayPictures';
import { DisplayPreview, type TrackedDisplayOption } from '@/features/settings/DisplayPreview';
import { addExcludedTagsInput } from '@/features/settings/excludedTagsInput';
import { buildNavMappingText, parseNavMappings } from '@/features/settings/keyboardNavigation';
import { createProfilesSettings, type ProfilesSettings } from '@/features/settings/ProfilesSettings';
import { ProviderSwitchboard } from '@/features/settings/ProviderSwitchboard';
import { drawGreeting, drawSendKeys } from '@/features/settings/settingPictures';
import { getAvailableLocales, getLocaleDisplayName, setLocale, t } from '@/i18n/i18n';
import type { Locale } from '@/i18n/types';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { addCommittedChoices, addOffOn, offOnChoices } from '@/shared/settings/ChoiceSetting';
import { CommittedControls } from '@/shared/settings/CommittedControls';
import { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';
import { renderEnvironmentSettingsSection } from '@/shared/settings/EnvironmentSettingsSection';
import { frameSettingsGroups } from '@/shared/settings/SettingsGroups';
import { resolveVaultFolderPath } from '@/utils/obsidianCompat';

type SettingsTabId = 'general' | 'providers' | 'profiles' | 'skills';

const PANE_LAYOUTS = ['single', 'dual'] as const;
type PaneLayout = typeof PANE_LAYOUTS[number];

/** Display options with a few fixed values, shown as buttons. */
type DisplayChoice = Exclude<DisplayOption, 'chatFontScale' | 'pluginRenderedFenceLanguages'>;

const FONT_SCALE = { min: 80, max: 120 } as const;

/** The shared host plus the capabilities of panels this tab renders. */
export type SettingsFeatureHost = FeatureHost & SkillsSettingsHost & { readonly profiles: Profiles };

interface SettingsPanel {
  readonly providers: Map<ProviderId, { phase: 'loading' } | { phase: 'rendered'; handle?: ProviderSettingsTabRenderHandle }>;
  readonly syncProviderEnablement: (providerId: ProviderId) => void;
  refreshTitleModels?: () => void;
  profiles?: ProfilesSettings;
  skills?: SkillsSettingsTab;
  stopEnvironment?: () => void;
}

export class ClaudianSettingTab extends PluginSettingTab {
  private readonly host: SettingsFeatureHost;
  private activeTab: SettingsTabId = 'general';
  private activeProviderTab: ProviderId | null = null;
  private activePaneLayout: PaneLayout = 'single';
  private panel: SettingsPanel | null = null;
  // Tab selection and edits survive Obsidian disposing and rebuilding the settings panel.
  private invalidTaskFolderLocation?: string;
  private invalidNavigation?: { value: string; error: string };
  private readonly textEdits: DebouncedSettingsWriter<ClaudianSettings>;
  private readonly controls = new CommittedControls();

  constructor(app: App, plugin: Plugin, host: SettingsFeatureHost) {
    super(app, plugin);
    this.host = host;
    this.textEdits = new DebouncedSettingsWriter(async (mutation) => {
      let promptChanged = false;
      // Compare inside the serialized transaction, then restart only after a changed prompt commits.
      await host.mutateSettings((settings) => {
        const { userName, systemPrompt } = settings;
        mutation(settings);
        promptChanged = settings.userName !== userName
          || settings.systemPrompt !== systemPrompt;
      });
      if (promptChanged) await this.restartServiceForPromptChange();
    }, error => {
      new Notice(error instanceof SettingsPostCommitError
        ? t('settings.refreshFailed')
        : t('settings.saveFailed'));
    });
  }

  openSettings(pluginId: string, tab?: SettingsTabId): void {
    if (tab) this.activeTab = tab;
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
    containerEl.addClass('claudian-fields');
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
    const showProvider = (selected: ProviderId | null): void => {
      switchboard.select(selected);
      for (const [id, content] of providerContents) {
        content.toggleClass('claudian-settings-provider-content--active', id === selected);
      }
    };
    const switchboard = new ProviderSwitchboard(providersContent, providerTabs.map(id => ({
      id,
      name: ProviderRegistry.getProviderDisplayName(id),
      icon: ProviderRegistry.getChatUIConfig(id).getProviderIcon?.() ?? undefined,
    })), (providerId) => {
      this.activeProviderTab = providerId;
      showProvider(providerId);
      void renderProviderTab(providerId);
    });
    const providerContentHost = providersContent.createDiv({
      cls: 'claudian-settings-provider-content-host',
    });
    const providerContents = new Map<ProviderId, HTMLDivElement>();
    // Disabled providers keep only their installation card; later sections collapse until enabled.
    const syncProviderEnablement = (providerId: ProviderId): void => {
      const enabled = ProviderRegistry.isEnabled(providerId, this.host.settings);
      switchboard.setEnabled(providerId, enabled);
      providerContents.get(providerId)?.toggleClass('claudian-settings-provider-content--disabled', !enabled);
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
          controls: this.controls,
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
      providerContents.set(providerId, providerContentHost.createDiv({ cls: 'claudian-settings-provider-content' }));
      syncProviderEnablement(providerId);
    }
    showProvider(this.activeProviderTab);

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

  /** Tabs for the options of single-pane and dual-pane chats. They only choose what is shown here. */
  private renderPaneTabs(parent: HTMLElement, preview: DisplayPreview): Record<PaneLayout, HTMLElement> {
    const el = parent.createDiv({ cls: 'claudian-settings-subsection claudian-settings-panes' });
    const tabsEl = el.createDiv({ cls: 'claudian-settings-pane-tabs', attr: { role: 'tablist', 'aria-label': t('settings.paneLayouts.label') } });
    const createTab = (layout: PaneLayout) => {
      const id = `claudian-settings-pane-${layout}`;
      const tabEl = tabsEl.createEl('button', {
        cls: 'claudian-settings-pane-tab',
        attr: { type: 'button', role: 'tab', id, 'aria-controls': `${id}-panel` },
      });
      tabEl.createSpan({ cls: `claudian-settings-pane-icon claudian-settings-pane-icon--${layout}`, attr: { 'aria-hidden': 'true' } });
      tabEl.createSpan({ text: t(`settings.paneLayouts.${layout}.name`) });
      const panelEl = el.createDiv({ cls: 'claudian-settings-pane-panel', attr: { role: 'tabpanel', id: `${id}-panel`, 'aria-labelledby': id } });
      panelEl.createDiv({ cls: 'claudian-settings-pane-desc', text: t(`settings.paneLayouts.${layout}.desc`) });
      tabEl.addEventListener('click', () => select(layout));
      return { tabEl, panelEl };
    };
    const tabs = { single: createTab('single'), dual: createTab('dual') };
    const select = (selected: PaneLayout): void => {
      if (selected !== this.activePaneLayout) preview.dismiss(tabs[this.activePaneLayout].panelEl);
      this.activePaneLayout = selected;
      for (const layout of PANE_LAYOUTS) {
        const { tabEl, panelEl } = tabs[layout];
        tabEl.setAttribute('aria-selected', String(layout === selected));
        tabEl.tabIndex = layout === selected ? 0 : -1;
        panelEl.hidden = layout !== selected;
      }
    };
    tabsEl.addEventListener('keydown', (event) => {
      const other = this.activePaneLayout === 'single' ? 'dual' : 'single';
      const targets: Partial<Record<string, PaneLayout>> = { ArrowLeft: other, ArrowRight: other, Home: 'single', End: 'dual' };
      const target = targets[event.key];
      if (!target) return;
      event.preventDefault();
      select(target);
      tabs[target].tabEl.focus();
    });
    select(this.activePaneLayout);
    return { single: tabs.single.panelEl, dual: tabs.dual.panelEl };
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

    const preview = new DisplayPreview(container, this.containerEl);
    const refreshPreview = (): void => preview.refresh();
    // The subsections share one card, and with it the preview above them.
    let sectionEl = container;
    const startSection = (name: string): void => {
      sectionEl = container.createDiv({ cls: 'claudian-settings-subsection', attr: { role: 'group', 'aria-label': name } });
      new AccessibleSetting(sectionEl).setName(name).setHeading(3);
    };
    const displaySetting = (option: DisplayOption, getStates: TrackedDisplayOption['getStates']): AccessibleSetting => {
      const name = t(`settings.${option}.name`);
      const setting = new AccessibleSetting(sectionEl).setName(name).setDesc(t(`settings.${option}.desc`));
      preview.track({ option, name, rowEl: setting.settingEl, getStates });
      return setting;
    };
    const displayChoices = <K extends DisplayChoice>(
      option: K,
      choices: ReadonlyArray<readonly [value: ClaudianSettings[K], label: string]>,
      onChanged = refreshPreview,
    ): AccessibleSetting => {
      const getValue = (): ClaudianSettings[K] => this.host.settings[option];
      const setting = displaySetting(option, () => ({ states: choices, current: getValue() }));
      addCommittedChoices(this.controls, setting, choices, getValue, async value => {
        await this.host.mutateSettings(settings => { settings[option] = value; });
      }, onChanged);
      return setting;
    };
    const offOn = offOnChoices();

    startSection(t('settings.displaySections.layout'));
    displayChoices('chatViewPlacement', [
      ['left-sidebar', t('settings.chatViewPlacement.leftSidebar')],
      ['main-tab', t('settings.chatViewPlacement.mainTab')],
      ['right-sidebar', t('settings.chatViewPlacement.rightSidebar')],
    ]);

    displayChoices('enableZenMode', offOn);

    const panePanels = this.renderPaneTabs(container, preview);
    sectionEl = panePanels.single;
    displayChoices('showChatTitle', offOn);
    // Dual-pane chats have the session manager instead of a tab bar.
    displayChoices('showTabTitlesByDefault', offOn);

    sectionEl = panePanels.dual;
    const dualPaneSetting = displayChoices('enableDualPane', offOn, () => syncDualPaneSide());
    const dualPaneSideSetting = displayChoices('dualPaneSide', [
      ['left', t('settings.dualPaneSide.left')],
      ['right', t('settings.dualPaneSide.right')],
    ]).setClass('claudian-setting-dependent');
    const syncDualPaneSide = (): void => {
      if (this.host.settings.enableDualPane) dualPaneSetting.settingEl.after(dualPaneSideSetting.settingEl);
      else dualPaneSideSetting.settingEl.remove();
      preview.refresh();
    };
    syncDualPaneSide();

    startSection(t('settings.displaySections.appearance'));
    // Compares the size in use with the ends of the slider.
    displaySetting('chatFontScale', () => {
      const current = this.host.settings.chatFontScale;
      const sizes = [...new Set([FONT_SCALE.min, current, FONT_SCALE.max])];
      return { states: sizes.map(size => [size, `${size}%`]), current };
    }).addSlider((slider) => {
      // Percentages of the note font size; the slider commits on release.
      slider.setLimits(FONT_SCALE.min, FONT_SCALE.max, 5).setDynamicTooltip();
      this.controls.bind(slider, () => this.host.settings.chatFontScale, async value => {
        await this.host.mutateSettings(settings => { settings.chatFontScale = value; });
      }, refreshPreview);
    });
    displayChoices('colorBlindFriendlyColors', offOn);
    displayChoices('enableFlavorTexts', offOn);

    startSection(t('settings.responses'));
    displayChoices('autoScrollMode', [
      ['off', t('settings.autoScrollMode.off')],
      ['prompt', t('settings.autoScrollMode.prompt')],
      ['always', t('settings.autoScrollMode.always')],
    ]);

    // Follows the draft, which commits a moment after typing stops.
    let fenceLanguages = textDraft.pluginRenderedFenceLanguages;
    displaySetting('pluginRenderedFenceLanguages', () => ({ states: offOn, current: fenceLanguages.length > 0 }))
      .setClass('claudian-settings-textarea')
      .addTextArea((text) => {
        text
          .setValue(textDraft.pluginRenderedFenceLanguages.join('\n'))
          .onChange((value) => {
            const languages = value.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean);
            const changesPictures = languages.length > 0 !== fenceLanguages.length > 0;
            fenceLanguages = languages;
            if (changesPictures) preview.refresh();
            this.textEdits.schedule('pluginRenderedFenceLanguages', (settings) => {
              settings.pluginRenderedFenceLanguages = [...languages];
            });
          });
        text.inputEl.addEventListener('blur', () => { void this.textEdits.flush(); });
        text.inputEl.rows = 3;
        text.inputEl.cols = 30;
      });

    // --- Conversations ---

    new AccessibleSetting(container).setName(t('settings.conversations')).setHeading();

    const autoTitleSetting = new AccessibleSetting(container)
      .setName(t('settings.autoTitle.name'))
      .setDesc(t('settings.autoTitle.desc'));
    addOffOn(this.controls, autoTitleSetting, () => this.host.settings.enableAutoTitleGeneration, async value => {
      await this.host.mutateSettings(settings => { settings.enableAutoTitleGeneration = value; });
    }, () => syncTitleRows());

    const titleLanguageSetting = new AccessibleSetting(container)
      .setName(t('settings.titleLanguage.name'))
      .setDesc(t('settings.titleLanguage.desc'))
      .addDropdown((dropdown) => {
        dropdown.addOption('', t('settings.titleLanguage.followInterface'));
        for (const locale of getAvailableLocales()) {
          dropdown.addOption(locale, getLocaleDisplayName(locale));
        }
        this.controls.bind(dropdown, () => this.host.settings.titleGenerationLocale || '', async value => {
          await this.host.mutateSettings(settings => { settings.titleGenerationLocale = value; });
        });
      });

    const titleModelSetting = new AccessibleSetting(container)
      .setName(t('settings.titleModel.name'))
      .setDesc(t('settings.titleModel.desc'))
      .setClass('claudian-setting-stacked')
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

        if (this.panel) this.panel.refreshTitleModels = refreshOptions;
        refreshOptions();
        this.controls.bind(dropdown, () => this.host.settings.titleGenerationModel || '', async value => {
          await this.host.mutateSettings(settings => {
            ProviderSettingsCoordinator.applyTitleGenerationModelSelection(settings, value);
          });
        }, refreshOptions);
      });
    const titleRows = [titleLanguageSetting.settingEl, titleModelSetting.settingEl];
    const syncTitleRows = (): void => {
      if (this.host.settings.enableAutoTitleGeneration) autoTitleSetting.settingEl.after(...titleRows);
      else titleRows.forEach(row => row.remove());
    };
    syncTitleRows();

    const archiveSetting = new AccessibleSetting(container)
      .setName(t('settings.sessionAutoArchiveAfter.name'))
      .setDesc(createFragment((fragment) => {
        fragment.append(
          t('settings.sessionAutoArchiveAfter.desc'),
          createEl('br'),
          t('settings.sessionAutoArchiveAfter.multiSelectHint'),
        );
      }));
    addCommittedChoices(this.controls, archiveSetting, [
      ['off', t('settings.sessionAutoArchiveAfter.off')],
      ['7d', t('settings.sessionAutoArchiveAfter.days7')],
      ['14d', t('settings.sessionAutoArchiveAfter.days14')],
      ['30d', t('settings.sessionAutoArchiveAfter.days30')],
    ], () => this.host.settings.sessionAutoArchiveAfter ?? 'off', async value => {
      await this.host.mutateSettings(settings => { settings.sessionAutoArchiveAfter = value; });
    });

    const archiveProjectsSetting = new AccessibleSetting(container)
      .setName(t('settings.sessionAutoArchiveProjectSessions.name'))
      .setDesc(t('settings.sessionAutoArchiveProjectSessions.desc'));
    addOffOn(this.controls, archiveProjectsSetting, () => this.host.settings.sessionAutoArchiveProjectSessions === true, async value => {
      await this.host.mutateSettings(settings => { settings.sessionAutoArchiveProjectSessions = value; });
    });

    // --- Content ---

    new AccessibleSetting(container).setName(t('settings.content')).setHeading();

    const userNameSetting = new AccessibleSetting(container)
      .setName(t('settings.userName.name'));
    const greet = drawGreeting(userNameSetting);
    greet(textDraft.userName);
    userNameSetting.addText((text) => {
      text
        .setPlaceholder(t('settings.userName.placeholder'))
        .setValue(textDraft.userName)
        .onChange((value) => {
          greet(value);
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

    const excludedTagsSetting = new AccessibleSetting(container)
      .setName(t('settings.excludedTags.name'))
      .setDesc(t('settings.excludedTags.desc'))
      .setClass('claudian-settings-textarea');
    addExcludedTagsInput(excludedTagsSetting.controlEl, {
      label: t('settings.excludedTags.name'),
      value: textDraft.excludedTags,
      onChange: (tags) => {
        this.textEdits.schedule('excludedTags', (settings) => { settings.excludedTags = [...tags]; });
      },
      onBlur: () => { void this.textEdits.flush(); },
    });

    // --- Input ---

    new AccessibleSetting(container).setName(t('settings.input')).setHeading();

    const sendKeySetting = new AccessibleSetting(container)
      .setName(t('settings.requireCommandOrControlEnterToSend.name'));
    const keysEl = container.createEl('dl', { cls: 'claudian-send-keys' });
    const syncSendKeys = (): void => drawSendKeys(keysEl, this.host.settings.requireCommandOrControlEnterToSend ?? false);
    syncSendKeys();
    addOffOn(this.controls, sendKeySetting, () => this.host.settings.requireCommandOrControlEnterToSend ?? false, async value => {
      await this.host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = value; });
    }, syncSendKeys);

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

    const experimentalChatSetting = new AccessibleSetting(container)
      .setName(t('settings.enableExperimentalChat.name'))
      .setDesc(t('settings.enableExperimentalChat.desc'));
    addOffOn(this.controls, experimentalChatSetting, () => this.host.settings.enableExperimentalChat, async value => {
      await this.host.mutateSettings(settings => { settings.enableExperimentalChat = value; });
    }, () => syncTaskLocation());

    const taskLocation = this.renderTaskFolderLocation(container);
    const syncTaskLocation = (): void => {
      if (this.host.settings.enableExperimentalChat) experimentalChatSetting.settingEl.after(taskLocation);
      else taskLocation.remove();
    };
    syncTaskLocation();

    const pluginAPISetting = new AccessibleSetting(container)
      .setName(t('settings.allowPluginAPIActions.name'))
      .setDesc(t('settings.allowPluginAPIActions.desc'));
    addOffOn(this.controls, pluginAPISetting, () => this.host.settings.allowPluginAPIActions, async value => {
      await this.host.mutateSettings(settings => { settings.allowPluginAPIActions = value; });
    });
    return stopEnvironment;
  }

  private renderTaskFolderLocation(container: HTMLElement): HTMLElement {
    const setting = new AccessibleSetting(container).setName(t('settings.taskFolderLocation.name'));
    const description = t('settings.taskFolderLocation.desc', { path: DEFAULT_TASK_FOLDER_LOCATION });
    setting.descEl.setAttribute('aria-live', 'polite');
    setting.addText(text => {
      const showValidation = (invalid: boolean) => {
        if (text.inputEl.getAttribute('aria-invalid') === String(invalid)) return;
        text.inputEl.setAttribute('aria-invalid', String(invalid));
        setting.setDesc(invalid ? t('settings.taskFolderLocation.invalid') : description);
      };
      const initial = this.invalidTaskFolderLocation ?? this.textEdits.projectDraft(this.host.settings).taskFolderLocation;
      text.setPlaceholder(DEFAULT_TASK_FOLDER_LOCATION).setValue(initial);
      showValidation(this.invalidTaskFolderLocation !== undefined);
      text.onChange(value => {
        const input = normalizeTaskFolderLocation(value);
        const path = input ? resolveVaultFolderPath(this.app.vault, normalizePath(input)) : input;
        showValidation(path === null);
        if (path === null) {
          this.invalidTaskFolderLocation = value;
          this.textEdits.discard('taskFolderLocation');
          return;
        }
        this.invalidTaskFolderLocation = undefined;
        this.textEdits.schedule('taskFolderLocation', settings => { settings.taskFolderLocation = path; });
      });
      text.inputEl.addEventListener('blur', () => {
        const submitted = text.inputEl.value;
        void this.textEdits.flush().then(saved => {
          if (saved && this.invalidTaskFolderLocation === undefined && text.inputEl.value === submitted) {
            text.setValue(this.host.settings.taskFolderLocation);
          }
        });
      });
    });
    return setting.settingEl;
  }

  private disposePanel(): void {
    const panel = this.panel;
    if (!panel) return;
    this.panel = null;
    this.controls.release();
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
    this.panel.refreshTitleModels?.();
  }

  private notifyProviderModelOptionsChanged(providerId: ProviderId): void {
    // The panel may have been rebuilt since the control that made this change.
    this.panel?.syncProviderEnablement(providerId);
    this.panel?.refreshTitleModels?.();
    this.host.notifyProviderChatOptionsChanged(providerId);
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
