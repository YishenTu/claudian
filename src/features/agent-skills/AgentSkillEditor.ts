import { type App, Notice, setIcon } from 'obsidian';

import { ManagedResourcePathError } from '@/core/storage/VaultFileAdapter';
import type { AgentSkillInput } from '@/features/agent-skills/AgentSkill';
import type { AgentSkillMutationResult } from '@/features/agent-skills/AgentSkillManagementCoordinator';
import {
  AgentSkillCollisionError,
  AgentSkillRepositoryError,
  AgentSkillRevisionConflictError,
} from '@/features/agent-skills/AgentSkillRepository';
import {
  ClaudeCommandCollisionError,
  ClaudeCommandRevisionConflictError,
} from '@/features/agent-skills/ClaudeCommandRepository';
import { AgentSkillValidationError,type AgentSkillValidationField } from '@/features/agent-skills/validateAgentSkill';
import { t } from '@/i18n/i18n';
import { EditorModal, FieldError } from '@/shared/modals/EditorModal';

export function storageErrorMessage(error: unknown): string {
  if (
    error instanceof AgentSkillRepositoryError
    || error instanceof ManagedResourcePathError
  ) {
    return error.message;
  }
  return 'Unexpected storage error';
}

/** The field a failed save is about, or null when no edit here can fix it. */
function fieldProblem(error: unknown, name: string): { field: AgentSkillValidationField; message: string } | null {
  if (error instanceof AgentSkillValidationError) return { field: error.field, message: error.message };
  if (error instanceof AgentSkillCollisionError) {
    return { field: 'name', message: t('settings.agentSkills.collisionFailed', { name }) };
  }
  if (error instanceof ClaudeCommandCollisionError) {
    return { field: 'name', message: t('settings.skills.commands.collisionFailed', { name }) };
  }
  return null;
}

export interface AgentSkillEditorOptions {
  title: string;
  initial: AgentSkillInput | null;
  /** The file being edited, around the name in its path. */
  file: { before: string; after: string };
  /** The file a conversion replaces. */
  replaces?: string;
  nameDesc?: string;
  descriptionDesc?: string;
  instructionsDesc?: string;
  /** Frontmatter keys the save will remove; shown as a warning before saving. */
  droppedKeys?: readonly string[];
  save(input: AgentSkillInput): Promise<AgentSkillMutationResult<{ name: string }>>;
  successMessage(name: string): string;
}

/** Edits a skill or command as the note it is: a file, its properties and its text. */
export class AgentSkillEditor extends EditorModal {
  constructor(app: App, private readonly options: AgentSkillEditorOptions) {
    super(app, options.title, 'claudian-agent-skill-modal');
  }

  onOpen(): void {
    const { initial, file, replaces, droppedKeys } = this.options;
    const strip = this.contentEl.createDiv({ cls: 'claudian-note-strip' });
    const tab = strip.createDiv({ cls: 'claudian-note-tab' });
    setIcon(tab.createSpan(), 'file-text');
    const tabName = tab.createSpan();
    const where = strip.createDiv({ cls: 'claudian-note-folder', attr: { dir: 'ltr' } });
    if (replaces) {
      where.createSpan({ text: replaces });
      where.createSpan({ text: ' → ', attr: { 'aria-hidden': 'true' } });
    }
    const folder = where.createSpan();
    const page = this.contentEl.createDiv({ cls: 'claudian-note-page' });

    if (droppedKeys?.length) {
      const warning = page.createDiv({ cls: 'claudian-agent-skill-warning' });
      setIcon(warning.createSpan({ attr: { 'aria-hidden': 'true' } }), 'triangle-alert');
      warning.createSpan({ text: t('settings.skills.droppedFrontmatterWarning', { keys: droppedKeys.join(', ') }) });
    }

    const properties = page.createDiv({ cls: 'claudian-note-properties' });
    const property = (icon: string, label: string): HTMLElement => {
      const key = properties.createDiv({ cls: 'claudian-note-key', attr: { 'aria-hidden': 'true' } });
      setIcon(key.createSpan(), icon);
      key.createSpan({ text: label });
      return properties.createDiv({ cls: 'claudian-note-value' });
    };
    const nameValue = property('type', t('settings.skills.sync.nameField'));
    const name = nameValue.createEl('input', { cls: 'claudian-plain-field claudian-note-name', attr: { type: 'text' } });
    const descriptionValue = property('text', t('settings.skills.sync.descriptionField'));
    const description = descriptionValue.createEl('textarea', { cls: 'claudian-plain-field', attr: { rows: '2' } });
    // Wraps, but stays the single line that providers read.
    description.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
    });
    const instructions = page.createEl('textarea', {
      cls: 'claudian-plain-field claudian-agent-skill-instructions', attr: { rows: '12' },
    });

    const fields = { name, description, instructions };
    const errors = {
      name: new FieldError(name, nameValue),
      description: new FieldError(description, descriptionValue),
      instructions: new FieldError(instructions, page),
    };
    const { note, saveButton } = this.addFooter(() => { void save(); });
    note.setAttribute('aria-hidden', 'true');
    const hints = {
      name: this.options.nameDesc ?? t('settings.agentSkills.modal.nameDesc'),
      description: this.options.descriptionDesc ?? t('settings.agentSkills.modal.descriptionDesc'),
      instructions: this.options.instructionsDesc ?? t('settings.agentSkills.modal.instructionsDesc'),
    };
    for (const key of ['name', 'description', 'instructions'] as const) {
      const field = fields[key];
      field.value = initial?.[key] ?? '';
      field.placeholder = t(`settings.agentSkills.modal.${key}Placeholder`);
      field.setAttribute('aria-label', t(`settings.agentSkills.modal.${key}`));
      field.setAttribute('aria-description', hints[key]);
      field.addEventListener('focus', () => { note.setText(hints[key]); });
    }
    const showFile = (): void => {
      const path = `${file.before}${name.value.trim() || '…'}${file.after}`;
      const split = path.lastIndexOf('/');
      folder.setText(path.slice(0, split));
      tabName.setText(path.slice(split + 1));
    };
    name.addEventListener('input', showFile);
    showFile();

    const setSaving = (saving: boolean): void => {
      for (const field of Object.values(fields)) field.disabled = saving;
      saveButton.disabled = saving;
    };
    const save = async (): Promise<void> => {
      setSaving(true);
      const input: AgentSkillInput = {
        name: name.value.trim(),
        description: description.value.trim().replace(/\s*\n\s*/g, ' '),
        instructions: instructions.value,
      };
      try {
        const result = await this.options.save(input);
        new Notice(result.refreshFailed
          ? t('settings.agentSkills.savedRefreshFailed')
          : this.options.successMessage(result.value.name));
        this.close();
      } catch (error) {
        // A disabled field cannot take the focus.
        setSaving(false);
        const problem = fieldProblem(error, input.name);
        if (problem) {
          errors[problem.field].show(problem.message);
        } else {
          new Notice(error instanceof AgentSkillRevisionConflictError || error instanceof ClaudeCommandRevisionConflictError
            ? t('settings.agentSkills.staleConflict')
            : t('settings.agentSkills.saveFailed', { message: storageErrorMessage(error) }));
        }
      }
    };
    name.focus();
  }
}
