import { type App, Notice, setIcon } from 'obsidian';

import { extractFirstParagraph } from '@/core/commands/slashCommand';
import type { AgentSkillDiagnostic, AgentSkillDocument } from '@/features/agent-skills/AgentSkill';
import { extraFrontmatterKeys } from '@/features/agent-skills/AgentSkillCodec';
import { AgentSkillEditor, type AgentSkillEditorOptions, storageErrorMessage } from '@/features/agent-skills/AgentSkillEditor';
import type {
  AgentSkillManagementCoordinator,
  AgentSkillMutationResult,
} from '@/features/agent-skills/AgentSkillManagementCoordinator';
import { AgentSkillRevisionConflictError, CLAUDE_COMMANDS_ROOT } from '@/features/agent-skills/AgentSkillRepository';
import {
  type ClaudeCommandDocument,
  ClaudeCommandRevisionConflictError,
  commandSkillName,
} from '@/features/agent-skills/ClaudeCommandRepository';
import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';

interface AgentSkillDeleteOptions {
  title: string;
  description: string;
  path: string;
  remove(): Promise<AgentSkillMutationResult<void>>;
  successMessage: string;
}

class AgentSkillDeleteModal extends AccessibleModal {
  constructor(app: App, private readonly options: AgentSkillDeleteOptions) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.options.title);
    this.contentEl.createEl('p', {
      text: this.options.description,
      cls: 'claudian-agent-skill-delete-description',
    });
    this.contentEl.createEl('code', { text: this.options.path });

    let removing = false;
    const remove = async (): Promise<void> => {
      if (removing) return;
      removing = true;
      deleteButton.disabled = true;
      try {
        const result = await this.options.remove();
        new Notice(result.refreshFailed
          ? t('settings.agentSkills.savedRefreshFailed')
          : this.options.successMessage);
        this.close();
      } catch (error) {
        if (
          error instanceof AgentSkillRevisionConflictError
          || error instanceof ClaudeCommandRevisionConflictError
        ) {
          new Notice(t('settings.agentSkills.staleConflict'));
          return;
        }
        new Notice(t('settings.agentSkills.deleteFailed', { message: storageErrorMessage(error) }));
      } finally {
        removing = false;
        deleteButton.disabled = false;
      }
    };

    const actions = this.contentEl.createDiv({ cls: 'claudian-agent-skill-modal-actions' });
    const cancelButton = actions.createEl('button', {
      attr: { type: 'button' },
      text: t('common.cancel'),
      cls: 'claudian-cancel-btn',
    });
    cancelButton.addEventListener('click', () => this.close());
    const deleteButton = actions.createEl('button', {
      attr: { type: 'button' },
      text: t('settings.agentSkills.delete.confirm'),
      cls: 'mod-warning',
    });
    deleteButton.addEventListener('click', () => {
      void remove();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export interface AgentSkillSettingsOptions {
  /** Describes the managed folder. */
  help?: string;
  /** Renders extra controls before the refresh and add buttons. */
  renderHeaderAccessory?: (actions: HTMLElement) => void;
  /** Omits the command section entirely when there are no commands. */
  hideEmptyCommands?: boolean;
  /** Replaces the refresh button's own re-read, for owners that must also re-read other state. */
  onRefresh?: () => void;
}

/** Lists one skills folder and, when the coordinator manages them, Claude commands. */
export class AgentSkillSettings {
  /** Disposal retires both current and future reads. */
  private renderGeneration: number | null = 0;
  private readonly rootEl: HTMLDivElement;

  constructor(
    containerEl: HTMLElement,
    private readonly coordinator: AgentSkillManagementCoordinator,
    private readonly app: App,
    private readonly options: AgentSkillSettingsOptions = {},
  ) {
    this.rootEl = containerEl.createDiv({ cls: 'claudian-agent-skills-manager' });
    void this.render();
  }

  /** Drops any in-flight render so a disposed panel never repaints. */
  dispose(): void {
    this.renderGeneration = null;
  }

  async render(): Promise<void> {
    if (this.renderGeneration === null) return;
    const generation = ++this.renderGeneration;
    let result;
    let commands;
    try {
      [result, commands] = await Promise.all([
        this.coordinator.list(),
        this.coordinator.listCommands(),
      ]);
    } catch {
      if (generation !== this.renderGeneration) return;
      this.rootEl.empty();
      this.#renderHeader();
      this.rootEl.createDiv({
        cls: 'claudian-agent-skills-error',
        text: t('settings.agentSkills.loadFailed'),
      });
      return;
    }
    if (generation !== this.renderGeneration) return;

    this.rootEl.empty();
    this.#renderHeader();

    if (result.skills.length === 0) {
      this.rootEl.createDiv({
        cls: 'claudian-sp-empty-state',
        text: t('settings.agentSkills.noSkills'),
      });
    } else {
      const list = this.rootEl.createDiv({ cls: 'claudian-sp-list' });
      for (const skill of result.skills) {
        this.#renderSkill(list, skill);
      }
    }

    if (this.coordinator.managesCommands && !(this.options.hideEmptyCommands && commands.commands.length === 0)) {
      this.#renderCommands(commands.commands);
    }

    // Only packages the user can fix or delete; links and unreadable files are left to Sync.
    const diagnostics = result.diagnostics.filter(diagnostic => diagnostic.repairName !== undefined);
    if (diagnostics.length > 0) {
      const diagnosticsEl = this.rootEl.createDiv({ cls: 'claudian-agent-skills-diagnostics' });
      diagnosticsEl.createDiv({
        cls: 'claudian-agent-skills-diagnostics-title',
        text: t('settings.agentSkills.diagnosticsTitle'),
      });
      for (const diagnostic of diagnostics) {
        this.#renderDiagnostic(diagnosticsEl, diagnostic);
      }
    }
  }

  #renderHeader(): void {
    const header = this.rootEl.createDiv({
      cls: 'claudian-sp-header claudian-agent-skills-header',
    });
    const help = header.createDiv({ cls: 'claudian-agent-skills-help' });
    help.createEl('h3', { cls: 'claudian-agent-skills-title', text: t('settings.tabs.skills') });
    if (this.options.help) help.createEl('p', { text: this.options.help });

    const actions = header.createDiv({ cls: 'claudian-sp-header-actions' });
    this.options.renderHeaderAccessory?.(actions);
    const refreshButton = actions.createEl('button', {
      cls: 'claudian-settings-action-btn',
      attr: { type: 'button', 'aria-label': t('common.refresh') },
    });
    setIcon(refreshButton, 'refresh-cw');
    refreshButton.addEventListener('click', () => {
      if (this.options.onRefresh) {
        this.options.onRefresh();
      } else {
        void this.render();
      }
    });
    const addButton = actions.createEl('button', {
      cls: 'claudian-settings-action-btn',
      attr: { type: 'button', 'aria-label': t('common.add') },
    });
    setIcon(addButton, 'plus');
    addButton.addEventListener('click', () => this.#openSkillEditor(null));
  }

  #renderSkill(list: HTMLElement, skill: AgentSkillDocument): void {
    const actions = this.#renderRow(list, skill.name, skill.description, () => this.#openSkillEditor(skill));
    this.#actionButton(actions, t('common.delete'), 'trash-2', () => {
      this.#openDelete({
        title: t('settings.agentSkills.delete.title'),
        description: t('settings.agentSkills.delete.description'),
        path: skill.directoryPath,
        remove: () => this.coordinator.trash(skill.name, skill.revision),
        successMessage: t('settings.agentSkills.deleted', { name: skill.name }),
      });
    }, 'claudian-settings-delete-btn');
  }

  /** A click anywhere on the row outside the returned actions opens it. */
  #renderRow(list: HTMLElement, name: string, description: string, open: () => void): HTMLElement {
    const item = list.createDiv({ cls: 'claudian-sp-item' });
    const info = item.createDiv({ cls: 'claudian-sp-info' });
    // The keyboard and accessible control for opening the row; its click bubbles to the row's.
    info.createEl('button', {
      text: name,
      cls: 'claudian-sp-item-name',
      attr: { type: 'button', 'aria-label': t('settings.agentSkills.edit', { name }) },
    });
    if (description) info.createDiv({ text: description, cls: 'claudian-sp-item-desc' });
    const actions = item.createDiv({ cls: 'claudian-sp-item-actions' });
    item.addEventListener('click', (event) => {
      if (!actions.contains(event.target as Node)) open();
    });
    return actions;
  }

  #renderCommands(commands: ClaudeCommandDocument[]): void {
    const section = this.rootEl.createDiv({ cls: 'claudian-agent-skills-commands' });
    const help = section.createDiv({ cls: 'claudian-agent-skills-help' });
    help.createEl('h3', { cls: 'claudian-agent-skills-title', text: t('settings.skills.commands.title') });
    help.createEl('p', { text: t('settings.skills.commands.hint') });
    if (commands.length === 0) {
      section.createDiv({ cls: 'claudian-sp-empty-state', text: t('settings.skills.commands.empty') });
      return;
    }
    const list = section.createDiv({ cls: 'claudian-sp-list' });
    for (const command of commands) {
      const actions = this.#renderRow(
        list,
        `/${command.name}`,
        command.description,
        () => this.#openCommandEditor(command),
      );
      this.#actionButton(
        actions,
        t('settings.skills.commands.convert'),
        'package',
        () => this.#openConvertEditor(command),
      );
      this.#actionButton(actions, t('common.delete'), 'trash-2', () => {
        this.#openDelete({
          title: t('settings.skills.commands.deleteTitle'),
          description: t('settings.skills.commands.deleteDescription'),
          path: command.filePath,
          remove: () => this.coordinator.trashCommand(command),
          successMessage: t('settings.skills.commands.deleted', { name: command.name }),
        });
      }, 'claudian-settings-delete-btn');
    }
  }

  #renderDiagnostic(container: HTMLElement, diagnostic: AgentSkillDiagnostic): void {
    const item = container.createDiv({ cls: 'claudian-agent-skills-diagnostic' });
    const info = item.createDiv({ cls: 'claudian-agent-skills-diagnostic-info' });
    info.createEl('code', { text: diagnostic.directoryPath });
    info.createSpan({ text: diagnostic.message });
    const name = diagnostic.repairName;
    if (name === undefined) return;

    const actions = item.createDiv({ cls: 'claudian-sp-item-actions' });
    this.#actionButton(actions, t('settings.agentSkills.fix'), 'wrench', () => {
      void this.#openRepairEditor(name);
    });
    const revision = diagnostic.repairRevision;
    if (revision !== undefined) {
      this.#actionButton(actions, t('common.delete'), 'trash-2', () => {
        this.#openDelete({
          title: t('settings.agentSkills.delete.title'),
          description: t('settings.agentSkills.delete.description'),
          path: diagnostic.directoryPath,
          remove: () => this.coordinator.trashBroken(name, revision),
          successMessage: t('settings.agentSkills.deleted', { name }),
        });
      }, 'claudian-settings-delete-btn');
    }
  }

  async #openRepairEditor(name: string): Promise<void> {
    let draft;
    try {
      draft = await this.coordinator.readForRepair(name);
    } catch (error) {
      new Notice(t('settings.agentSkills.saveFailed', { message: storageErrorMessage(error) }));
      return;
    }
    if (this.renderGeneration === null) return;
    this.#openEditor({
      title: t('settings.agentSkills.modal.titleFix'),
      file: this.#skillFile,
      initial: draft.input,
      droppedKeys: this.#droppedKeys(draft.frontmatter),
      save: input => this.coordinator.repair(name, draft.revision, input),
      successMessage: fixedName => t('settings.agentSkills.fixed', { name: fixedName }),
    });
  }

  #openEditor(options: AgentSkillEditorOptions): void {
    new AgentSkillEditor(this.app, {
      ...options,
      save: async input => this.#renderAfter(await options.save(input)),
    }).open();
  }

  #openDelete(options: AgentSkillDeleteOptions): void {
    new AgentSkillDeleteModal(this.app, {
      ...options,
      remove: async () => this.#renderAfter(await options.remove()),
    }).open();
  }

  #renderAfter<T>(result: T): T {
    void this.render();
    return result;
  }

  #actionButton(
    container: HTMLElement,
    label: string,
    icon: string,
    onClick: () => void,
    extraClass = '',
  ): void {
    const button = container.createEl('button', {
      cls: `claudian-settings-action-btn${extraClass ? ` ${extraClass}` : ''}`,
      attr: { type: 'button', 'aria-label': label },
    });
    setIcon(button, icon);
    button.addEventListener('click', onClick);
  }

  get #skillFile(): AgentSkillEditorOptions['file'] {
    return { before: `${this.coordinator.skillsRoot}/`, after: '/SKILL.md' };
  }

  #droppedKeys(frontmatter: Record<string, unknown>): string[] {
    return this.coordinator.frontmatterPolicy === 'portable' ? extraFrontmatterKeys(frontmatter) : [];
  }

  #openSkillEditor(existing: AgentSkillDocument | null): void {
    this.#openEditor({
      title: t(existing ? 'settings.agentSkills.modal.titleEdit' : 'settings.agentSkills.modal.titleAdd'),
      file: this.#skillFile,
      initial: existing,
      droppedKeys: existing ? this.#droppedKeys(existing.frontmatter) : [],
      save: input => (
        existing
          ? this.coordinator.update(existing.name, existing.revision, input)
          : this.coordinator.create(input)
      ),
      successMessage: name => t(
        existing ? 'settings.agentSkills.updated' : 'settings.agentSkills.created',
        { name },
      ),
    });
  }

  #openCommandEditor(command: ClaudeCommandDocument): void {
    this.#openEditor({
      title: t('settings.skills.commands.editTitle'),
      file: { before: `${CLAUDE_COMMANDS_ROOT}/`, after: '.md' },
      initial: command,
      nameDesc: t('settings.skills.commands.nameDesc'),
      descriptionDesc: t('settings.skills.commands.descriptionDesc'),
      instructionsDesc: t('settings.skills.commands.instructionsDesc'),
      droppedKeys: this.#droppedKeys(command.frontmatter),
      save: input => this.coordinator.updateCommand(command, input),
      successMessage: name => t('settings.skills.commands.updated', { name }),
    });
  }

  #openConvertEditor(command: ClaudeCommandDocument): void {
    this.#openEditor({
      title: t('settings.skills.commands.convertTitle'),
      file: this.#skillFile,
      replaces: command.filePath,
      initial: {
        name: commandSkillName(command.name),
        description: command.description || extractFirstParagraph(command.instructions) || '',
        instructions: command.instructions,
      },
      droppedKeys: this.#droppedKeys(command.frontmatter),
      save: input => this.coordinator.convertCommand(command, input),
      successMessage: name => t('settings.skills.commands.converted', { name }),
    });
  }
}
