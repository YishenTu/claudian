import { type App, Notice } from 'obsidian';

import { normalizeHiddenCommandList } from '@/core/providers/commands/hiddenCommands';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import type { ClaudianSettings } from '@/core/types/settings';
import { AgentSkillManagementCoordinator } from '@/features/agent-skills/AgentSkillManagementCoordinator';
import {
  AGENT_SKILLS_ROOT,
  AgentSkillRepository,
  CLAUDE_SKILLS_ROOT,
} from '@/features/agent-skills/AgentSkillRepository';
import { AgentSkillSettings, type AgentSkillSettingsOptions } from '@/features/agent-skills/AgentSkillSettings';
import { ClaudeCommandRepository } from '@/features/agent-skills/ClaudeCommandRepository';
import { ClaudeSkillSync } from '@/features/agent-skills/ClaudeSkillSync';
import { SkillSyncModal } from '@/features/agent-skills/SkillSyncModal';
import type { FeatureHost } from '@/features/FeatureHost';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import type { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';

type SkillsSubTab = 'claude' | 'shared';

/** Capabilities the skills panel uses; it publishes vault skill changes through its host. */
export interface SkillsSettingsHost extends Pick<FeatureHost, 'settings' | 'mutateSettings'> {
  notifyAgentSkillsChanged(): Promise<void>;
}


/**
 * Filesystem management for vault skills. The sync state is read from disk on
 * every render because a folder link is per device.
 */
export class SkillsSettingsTab {
  private activeSubTab: SkillsSubTab = 'claude';
  /** A disposed tab has no generation. Its last panels stay mounted during a refresh. */
  private renderGeneration: number | null = 0;
  private readonly panels: AgentSkillSettings[] = [];
  private readonly sync: ClaudeSkillSync;
  private readonly bodyEl: HTMLElement;

  constructor(
    containerEl: HTMLElement,
    private readonly app: App,
    private readonly files: VaultFileAdapter,
    private readonly host: SkillsSettingsHost,
    private readonly textEdits: DebouncedSettingsWriter<ClaudianSettings>,
  ) {
    this.sync = new ClaudeSkillSync(files);
    this.bodyEl = containerEl.createDiv({ cls: 'claudian-skills-tab' });
    this.#renderHiddenCommands(containerEl);
    void this.render();
  }

  flush(): void {
    void this.textEdits.flush();
  }

  dispose(): void {
    void this.textEdits.flush();
    this.renderGeneration = null;
    this.#disposePanels();
  }

  async render(): Promise<void> {
    if (this.renderGeneration === null) return;
    const generation = ++this.renderGeneration;
    const result = await this.sync.readState().then(
      state => ({ state }),
      (error: unknown) => ({ error }),
    );
    if (generation !== this.renderGeneration) return;

    this.#disposePanels();
    this.bodyEl.empty();

    if ('error' in result) {
      this.bodyEl.createDiv({
        cls: 'claudian-skills-status',
        text: t('settings.skills.status.error', {
          message: result.error instanceof Error ? result.error.message : String(result.error),
        }),
      });
      return;
    }
    const { state } = result;
    // The vault-wide flag says whether this vault was unified; the link on this
    // device is checked separately, so another device that lost the link gets Resync.
    const linked = state === 'linked';
    const synced = linked || this.host.settings.skillsSynced;
    if (!synced && (state === 'folder' || state === 'missing')) {
      this.#renderBeforeSync();
      return;
    }

    // After sync there is one list. A healthy link gets a green dot; anything else
    // at .claude/skills (missing, a broken or foreign link, a folder or a file) gets Resync.
    const policy = synced ? 'portable' : 'preserve';
    this.#renderPanel(
      this.bodyEl,
      new AgentSkillRepository(this.files, { frontmatterPolicy: policy }),
      new ClaudeCommandRepository(this.files, { frontmatterPolicy: policy }),
      {
        title: t('settings.tabs.skills'),
        help: null,
        // Leftover commands are the exception after sync, so show the section only when there are some.
        hideEmptyCommands: true,
        renderHeaderAccessory: actions => {
          if (linked) {
            actions.createSpan({
              cls: 'claudian-skills-synced-dot',
              attr: { role: 'img', 'aria-label': t('settings.skills.synced') },
            });
          } else {
            this.#renderSyncButton(actions, 'settings.skills.actions.resync');
          }
        },
      },
    );
  }

  #renderBeforeSync(): void {
    const subTabs = this.bodyEl.createDiv({ cls: 'claudian-settings-provider-tabs claudian-skills-subtabs' });
    const panelHost = this.bodyEl.createDiv({ cls: 'claudian-skills-subtab-content' });
    const buttons = new Map<SkillsSubTab, HTMLButtonElement>();
    const panels = new Map<SkillsSubTab, HTMLElement>();
    const select = (): void => {
      for (const [id, button] of buttons) {
        const active = id === this.activeSubTab;
        button.toggleClass('claudian-settings-provider-tab--active', active);
        button.setAttribute('aria-pressed', String(active));
        panels.get(id)?.toggleClass('claudian-settings-provider-content--active', active);
      }
    };
    for (const id of ['claude', 'shared'] as const) {
      const button = subTabs.createEl('button', {
        cls: 'claudian-settings-provider-tab',
        text: t(`settings.skills.subTabs.${id}`),
        attr: { type: 'button' },
      });
      buttons.set(id, button);
      panels.set(id, panelHost.createDiv({ cls: 'claudian-settings-provider-content' }));
      button.addEventListener('click', () => {
        this.activeSubTab = id;
        select();
      });
    }
    this.#renderSyncButton(subTabs.createDiv({ cls: 'claudian-skills-subtabs-actions' }), 'settings.skills.actions.sync');
    select();

    this.#renderPanel(
      panels.get('claude')!,
      new AgentSkillRepository(this.files, { root: CLAUDE_SKILLS_ROOT, readPolicy: 'lenient' }),
      new ClaudeCommandRepository(this.files),
      { help: t('settings.skills.claudeHelp') },
    );
    this.#renderPanel(
      panels.get('shared')!,
      new AgentSkillRepository(this.files, { root: AGENT_SKILLS_ROOT }),
      null,
      { help: t('settings.skills.sharedHelp') },
    );
  }

  #renderSyncButton(container: HTMLElement, labelKey: TranslationKey): void {
    const button = container.createEl('button', {
      cls: 'mod-cta',
      text: t(labelKey),
      attr: { type: 'button' },
    });
    button.addEventListener('click', () => {
      new SkillSyncModal(this.app, this.sync, result => {
        void (async () => {
          if (result?.linked && !this.host.settings.skillsSynced) {
            await this.host.mutateSettings(settings => { settings.skillsSynced = true; }).catch(() => undefined);
          }
          await this.render();
        })();
        void this.host.notifyAgentSkillsChanged().catch(() => {
          new Notice(t('settings.agentSkills.savedRefreshFailed'));
        });
      }).open();
    });
  }

  #renderPanel(
    container: HTMLElement,
    repository: AgentSkillRepository,
    commands: ClaudeCommandRepository | null,
    options: AgentSkillSettingsOptions,
  ): void {
    const coordinator = new AgentSkillManagementCoordinator(
      repository,
      () => this.host.notifyAgentSkillsChanged(),
      commands,
    );
    // Refresh re-reads the link state too, which can change outside Obsidian.
    this.panels.push(new AgentSkillSettings(container, coordinator, this.app, {
      ...options,
      onRefresh: () => void this.render(),
    }));
  }

  #renderHiddenCommands(containerEl: HTMLElement): void {
    new AccessibleSetting(containerEl)
      .setName(t('settings.skills.hidden.name'))
      .setDesc(t('settings.skills.hidden.desc'))
      .setClass('claudian-settings-textarea')
      .setClass('claudian-skills-hidden-setting')
      .addTextArea((text) => {
        text
          .setPlaceholder(t('settings.skills.hidden.placeholder'))
          .setValue(this.textEdits.projectDraft(this.host.settings).hiddenCommands.join('\n'))
          .onChange((value) => {
            this.textEdits.schedule('hiddenCommands', (settings) => {
              settings.hiddenCommands = normalizeHiddenCommandList(value.split(/\r?\n/));
            });
          });
        text.inputEl.addEventListener('blur', () => { void this.textEdits.flush(); });
        text.inputEl.rows = 4;
        text.inputEl.cols = 30;
        text.inputEl.setAttribute('aria-label', t('settings.skills.hidden.name'));
      });
  }

  #disposePanels(): void {
    for (const panel of this.panels) panel.dispose();
    this.panels.length = 0;
  }
}
