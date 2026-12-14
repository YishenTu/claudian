import type { App } from 'obsidian';
import { Notice, setIcon } from 'obsidian';

import type { SettingsTextEdits } from '@/core/providers/types';
import { SettingsPostCommitError } from '@/core/types/settings';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

import {
  getEnvironmentScopeUpdates,
  resolveEnvironmentSnippetScope,
} from '../../core/providers/providerEnvironment';
import type { ProviderHost } from '../../core/providers/ProviderHost';
import type { EnvironmentScope, EnvSnippet } from '../../core/types';
import { t } from '../../i18n/i18n';
import { confirmDelete } from '../modals/ConfirmModal';
import { applyEnvironmentEdits, environmentText } from './environmentEdits';

export class EnvSnippetModal extends AccessibleModal {
  snippet: EnvSnippet | null;
  snippetScope: EnvironmentScope;
  onSave: (snippet: EnvSnippet) => void | Promise<void>;

  constructor(
    app: App,
    private readonly initialText: string,
    snippet: EnvSnippet | null,
    scope: EnvironmentScope,
    onSave: (snippet: EnvSnippet) => void | Promise<void>,
  ) {
    super(app);
    this.snippet = snippet;
    this.snippetScope = scope;
    this.onSave = onSave;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle(this.snippet ? t('settings.envSnippets.modal.titleEdit') : t('settings.envSnippets.modal.titleSave'));

    this.modalEl.addClass('claudian-env-snippet-modal');

    let nameEl: HTMLInputElement;
    let descEl: HTMLInputElement;
    let envVarsEl: HTMLTextAreaElement;

    // !e.isComposing for IME support (Chinese, Japanese, Korean, etc.)
    let saving = false;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void saveSnippet();
      }
    };

    const saveSnippet = async () => {
      if (saving) return;
      const name = nameEl.value.trim();
      if (!name) {
        new Notice(t('settings.envSnippets.nameRequired'));
        return;
      }

      const snippet: EnvSnippet = {
        id: this.snippet?.id || `snippet-${Date.now()}`,
        name,
        description: descEl.value.trim(),
        envVars: envVarsEl.value,
        scope: resolveEnvironmentSnippetScope(
          envVarsEl.value,
          this.snippet?.scope ?? this.snippetScope,
        ),
        // Aliases saved by earlier versions are kept; the editor no longer derives them from the environment.
        modelAliases: this.snippet?.modelAliases,
      };

      saving = true;
      const controls = contentEl.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>(
        'input, textarea, button:not(.claudian-cancel-btn)',
      );
      for (const control of controls) control.disabled = true;
      try {
        await this.onSave(snippet);
        this.close();
      } catch (error) {
        const committed = error instanceof SettingsPostCommitError;
        new Notice(t(committed ? 'settings.envSnippets.refreshFailed'
          : this.snippet ? 'settings.envSnippets.updateFailed' : 'settings.envSnippets.saveFailed'));
        if (committed) this.close();
      } finally {
        saving = false;
        for (const control of controls) control.disabled = false;
      }
    };

    new AccessibleSetting(contentEl)
      .setName(t('settings.envSnippets.modal.name'))
      .setDesc(t('settings.envSnippets.modal.namePlaceholder'))
      .addText((text) => {
        nameEl = text.inputEl;
        nameEl.setAttribute('aria-label', t('settings.envSnippets.modal.name'));
        text.setValue(this.snippet?.name || '');
                text.inputEl.addEventListener('keydown', handleKeyDown);
      });

    new AccessibleSetting(contentEl)
      .setName(t('settings.envSnippets.modal.description'))
      .setDesc(t('settings.envSnippets.modal.descPlaceholder'))
      .addText((text) => {
        descEl = text.inputEl;
        descEl.setAttribute('aria-label', t('settings.envSnippets.modal.description'));
        text.setValue(this.snippet?.description || '');
                text.inputEl.addEventListener('keydown', handleKeyDown);
      });

    const envVarsSetting = new AccessibleSetting(contentEl)
      .setName(t('settings.envSnippets.modal.envVars'))
      .setDesc(t('settings.envSnippets.modal.envVarsPlaceholder'))
      .addTextArea((text) => {
        envVarsEl = text.inputEl;
        envVarsEl.setAttribute('aria-label', t('settings.envSnippets.modal.envVars'));
        text.setValue(this.initialText);
        text.inputEl.rows = 8;
      });
    envVarsSetting.settingEl.addClass('claudian-env-snippet-setting');
    envVarsSetting.controlEl.addClass('claudian-env-snippet-control');

    const buttonContainer = contentEl.createDiv({ cls: 'claudian-snippet-buttons' });

    const cancelBtn = buttonContainer.createEl('button', {
      text: t('settings.envSnippets.modal.cancel'),
      cls: 'claudian-cancel-btn',
      attr: { type: 'button' },
    });
    cancelBtn.addEventListener('click', () => this.close());

    const saveBtn = buttonContainer.createEl('button', {
      text: this.snippet ? t('settings.envSnippets.modal.update') : t('settings.envSnippets.modal.save'),
      cls: 'claudian-save-btn',
      attr: { type: 'button' },
    });
    saveBtn.addEventListener('click', () => { void saveSnippet(); });

    // Focus name input after modal is rendered (timeout for Windows compatibility)
    contentEl.ownerDocument.defaultView?.setTimeout(() => { if (nameEl.isConnected) nameEl.focus(); }, 50);
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export class EnvSnippetManager {
  constructor(
    private readonly containerEl: HTMLElement,
    private readonly plugin: ProviderHost,
    private readonly scope: EnvironmentScope,
    private readonly textEdits: SettingsTextEdits,
    private readonly onEnvironmentApplied?: () => void,
  ) {
    this.render();
  }

  private render() {
    this.containerEl.empty();

    const headerEl = this.containerEl.createDiv({ cls: 'claudian-snippet-header' });
    headerEl.createSpan({ text: t('settings.envSnippets.name'), cls: 'claudian-snippet-label' });

    const snippets = this.plugin.settings.envSnippets.filter((snippet) => this.#shouldDisplaySnippet(snippet));

    // The empty state is itself the save action, so the header button only appears beside a list.
    if (snippets.length === 0) {
      const emptyBtn = this.containerEl.createEl('button', {
        cls: 'claudian-snippet-empty',
        attr: { type: 'button' },
      });
      setIcon(emptyBtn.createSpan({ cls: 'claudian-snippet-empty-icon' }), 'plus');
      emptyBtn.createSpan({ text: t('settings.envSnippets.saveCurrent') });
      emptyBtn.addEventListener('click', () => {
        void this.#saveCurrentEnv();
      });
      return;
    }

    const saveBtn = headerEl.createEl('button', {
      cls: 'claudian-settings-action-btn',
      attr: { type: 'button', 'aria-label': t('settings.envSnippets.addBtn') },
    });
    setIcon(saveBtn, 'plus');
    saveBtn.addEventListener('click', () => {
      void this.#saveCurrentEnv();
    });

    const listEl = this.containerEl.createDiv({ cls: 'claudian-snippet-list' });

    for (const snippet of snippets) {
      const itemEl = listEl.createDiv({ cls: 'claudian-snippet-item' });

      const infoEl = itemEl.createDiv({ cls: 'claudian-snippet-info' });

      const nameEl = infoEl.createDiv({ cls: 'claudian-snippet-name' });
      nameEl.setText(snippet.name);

      if (snippet.description) {
        const descEl = infoEl.createDiv({ cls: 'claudian-snippet-description' });
        descEl.setText(snippet.description);
      }

      const actionsEl = itemEl.createDiv({ cls: 'claudian-snippet-actions' });

      const restoreBtn = actionsEl.createEl('button', {
        cls: 'claudian-settings-action-btn',
        attr: { type: 'button', 'aria-label': t('settings.envSnippets.insert') },
      });
      setIcon(restoreBtn, 'clipboard-paste');
      restoreBtn.addEventListener('click', () => {
        void this.#insertSnippet(snippet);
      });

      const editBtn = actionsEl.createEl('button', {
        cls: 'claudian-settings-action-btn',
        attr: { type: 'button', 'aria-label': t('common.edit') },
      });
      setIcon(editBtn, 'pencil');
      editBtn.addEventListener('click', () => {
        this.#editSnippet(snippet);
      });

      const deleteBtn = actionsEl.createEl('button', {
        cls: 'claudian-settings-action-btn claudian-settings-delete-btn',
        attr: { type: 'button', 'aria-label': t('common.delete') },
      });
      setIcon(deleteBtn, 'trash-2');
      deleteBtn.addEventListener('click', () => {
        void (async (): Promise<void> => {
        try {
          if (await confirmDelete(this.plugin.app, t('settings.envSnippets.deleteConfirm', { name: snippet.name }))) {
            await this.#deleteSnippet(snippet);
          }
        } catch {
          new Notice(t('settings.envSnippets.deleteFailed'));
        }
        })();
      });
    }
  }

  async #saveCurrentEnv() {
    const modal = new EnvSnippetModal(
      this.plugin.app,
      environmentText(this.plugin, this.textEdits, this.scope),
      null,
      this.scope,
      async (snippet) => {
        try {
          await this.plugin.mutateSettings((settings) => {
            settings.envSnippets.push(snippet);
          });
        } finally {
          // The committed snapshot may have advanced even when publication failed.
          this.render();
        }
        new Notice(t('settings.envSnippets.saved', { name: snippet.name }));
      }
    );
    modal.open();
  }

  async #insertSnippet(snippet: EnvSnippet) {
    const snippetContent = snippet.envVars.trim();
    const updates = getEnvironmentScopeUpdates(
      snippetContent,
      snippet.scope ?? this.scope,
    );

    if (await applyEnvironmentEdits(this.plugin, this.textEdits, updates, 'settings.envSnippets.insertFailed')) {
      this.onEnvironmentApplied?.();
    }
  }

  #editSnippet(snippet: EnvSnippet) {
    const modal = new EnvSnippetModal(
      this.plugin.app,
      snippet.envVars,
      snippet,
      this.scope,
      async (updatedSnippet) => {
        const exists = this.plugin.settings.envSnippets.some(s => s.id === snippet.id);
        if (exists) {
          try {
            await this.plugin.mutateSettings((settings) => {
              const index = settings.envSnippets.findIndex(s => s.id === snippet.id);
              if (index !== -1) {
                settings.envSnippets[index] = updatedSnippet;
              }
            });
          } finally {
            this.render();
          }
          new Notice(t('settings.envSnippets.updated', { name: updatedSnippet.name }));
        }
      }
    );
    modal.open();
  }

  async #deleteSnippet(snippet: EnvSnippet) {
    await this.plugin.mutateSettings((settings) => {
      settings.envSnippets = settings.envSnippets.filter(s => s.id !== snippet.id);
    });
    this.render();
    new Notice(t('settings.envSnippets.deleted', { name: snippet.name }));
  }

  #shouldDisplaySnippet(snippet: EnvSnippet): boolean {
    if (this.scope === 'shared') {
      return !snippet.scope || snippet.scope === 'shared';
    }

    return snippet.scope === this.scope;
  }
}
