import { type App, Notice } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, RoleCreateInput, RoleRecord } from '@/core/types';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { applyProjectColor } from '@/features/chat/projects/projectColor';
import { ProjectColorPicker } from '@/features/chat/projects/ProjectColorPicker';
import { ProjectIconPicker } from '@/features/chat/projects/ProjectIconPicker';
import { DEFAULT_ROLE_ICON } from '@/features/chat/roles/RoleChip';
import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { confirmDelete } from '@/shared/modals/ConfirmModal';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

export interface RoleEditorInitialSelection {
  providerId?: ProviderId;
  model?: string;
  reasoning?: string | null;
  permissionMode?: string;
}

export interface RoleEditorOptions {
  /** Role being edited; null creates a new role. */
  role: RoleRecord | null;
  settings: Readonly<ClaudianSettings>;
  getEnvironmentVariables?: (providerId?: ProviderId) => string;
  initialSelection?: RoleEditorInitialSelection;
  save(input: RoleCreateInput): Promise<void>;
  deleteRole?: () => Promise<void>;
}

/**
 * Modal editor for creating or modifying a custom role/cast member with CLI, model, reasoning,
 * permission defaults, visual badge, and role instructions.
 */
export class RoleEditorModal extends AccessibleModal {
  private nameInput!: HTMLInputElement;
  private descInput!: HTMLInputElement;
  private iconPicker!: ProjectIconPicker;
  private colorPicker!: ProjectColorPicker;
  private providerSelect!: HTMLSelectElement;
  private modelSelect!: HTMLSelectElement;
  private reasoningSetting!: AccessibleSetting;
  private reasoningSelect!: HTMLSelectElement;
  private permissionSetting!: AccessibleSetting;
  private permissionSelect!: HTMLSelectElement;
  private instructionsArea!: HTMLTextAreaElement;
  private deleteButton: HTMLButtonElement | null = null;
  private saveButton!: HTMLButtonElement;
  private saving = false;

  private selectedProviderId!: ProviderId;
  private selectedModel = '';
  private selectedReasoning = '';
  private selectedPermissionMode = '';

  constructor(app: App, private readonly options: RoleEditorOptions) {
    super(app);
  }

  onOpen(): void {
    const { role, settings, initialSelection } = this.options;
    this.setTitle(role ? t('chat.roles.editor.titleEdit') : t('chat.roles.editor.titleNew'));
    this.modalEl.addClass('claudian-role-modal');

    const rawSettings = settings as unknown as Record<string, unknown>;
    const enabledProviders = ProviderRegistry.getEnabledProviderIds(rawSettings);
    const availableProviders = role && !enabledProviders.includes(role.providerId)
      ? [role.providerId, ...enabledProviders]
      : enabledProviders;

    this.selectedProviderId = role?.providerId
      ?? (initialSelection?.providerId && availableProviders.includes(initialSelection.providerId)
        ? initialSelection.providerId
        : availableProviders[0])
      ?? ProviderRegistry.resolveSettingsProviderId(rawSettings);
    this.selectedModel = role?.model ?? initialSelection?.model ?? '';
    this.selectedReasoning = role?.reasoning ?? initialSelection?.reasoning ?? '';
    this.selectedPermissionMode = role?.permissionMode ?? initialSelection?.permissionMode ?? '';

    const nameSetting = new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.name'))
      .setDesc(t('chat.roles.editor.nameDesc'))
      .addText((text) => {
        this.nameInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.roles.editor.name'));
        text
          .setValue(role?.name ?? '')
          .setPlaceholder(t('chat.roles.editor.namePlaceholder'));
        text.inputEl.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' || event.isComposing) return;
          event.preventDefault();
          void this.save();
        });
      });
    nameSetting.settingEl.addClass('claudian-project-name-setting');
    this.iconPicker = new ProjectIconPicker(nameSetting.controlEl, {
      keymap: this.app.keymap,
      value: role?.icon,
      defaultIcon: DEFAULT_ROLE_ICON,
    });
    nameSetting.controlEl.prepend(this.iconPicker.el);
    applyProjectColor(this.iconPicker.el, role?.color);

    const colorSetting = new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.color'))
      .setDesc(t('chat.roles.editor.colorDesc'));
    this.colorPicker = new ProjectColorPicker(colorSetting.controlEl, {
      value: role?.color,
      labelEl: colorSetting.nameEl,
      onChange: color => applyProjectColor(this.iconPicker.el, color),
    });

    new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.description'))
      .setDesc(t('chat.roles.editor.descriptionDesc'))
      .addText((text) => {
        this.descInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.roles.editor.description'));
        text
          .setValue(role?.description ?? '')
          .setPlaceholder(t('chat.roles.editor.descriptionPlaceholder'));
        text.inputEl.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' || event.isComposing) return;
          event.preventDefault();
          void this.save();
        });
      });

    new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.provider'))
      .setDesc(t('chat.roles.editor.providerDesc'))
      .addDropdown((dropdown) => {
        this.providerSelect = dropdown.selectEl;
        for (const providerId of availableProviders) {
          dropdown.addOption(providerId, ProviderRegistry.getProviderDisplayName(providerId));
        }
        dropdown.setValue(this.selectedProviderId);
        dropdown.onChange((value) => {
          this.selectedProviderId = value;
          this.selectedModel = '';
          this.selectedReasoning = '';
          this.selectedPermissionMode = '';
          this.refreshProviderDependents();
        });
      });

    new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.model'))
      .setDesc(t('chat.roles.editor.modelDesc'))
      .addDropdown((dropdown) => {
        this.modelSelect = dropdown.selectEl;
        dropdown.onChange((value) => {
          this.selectedModel = value;
          this.refreshReasoningOptions();
        });
      });

    this.reasoningSetting = new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.reasoning'))
      .setDesc(t('chat.roles.editor.reasoningDesc'))
      .addDropdown((dropdown) => {
        this.reasoningSelect = dropdown.selectEl;
        dropdown.onChange((value) => {
          this.selectedReasoning = value;
        });
      });

    this.permissionSetting = new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.permission'))
      .setDesc(t('chat.roles.editor.permissionDesc'))
      .addDropdown((dropdown) => {
        this.permissionSelect = dropdown.selectEl;
        dropdown.onChange((value) => {
          this.selectedPermissionMode = value;
        });
      });

    new AccessibleSetting(this.contentEl)
      .setName(t('chat.roles.editor.instructions'))
      .setDesc(t('chat.roles.editor.instructionsDesc'));
    this.instructionsArea = this.contentEl.createEl('textarea', {
      cls: 'claudian-role-instructions',
      attr: {
        rows: '8',
        'aria-label': t('chat.roles.editor.instructions'),
        placeholder: t('chat.roles.editor.instructionsPlaceholder'),
      },
    });
    this.instructionsArea.value = role?.instructions ?? '';

    this.refreshProviderDependents();

    const actions = this.contentEl.createDiv({ cls: 'claudian-role-modal-actions' });
    if (role && this.options.deleteRole) {
      this.deleteButton = actions.createEl('button', {
        cls: 'claudian-delete-btn mod-warning',
        text: t('common.delete'),
        attr: { type: 'button' },
      });
      this.deleteButton.addEventListener('click', () => {
        void this.handleDelete(role);
      });
    }

    const rightActions = actions.createDiv({ cls: 'claudian-role-modal-actions-right' });
    const cancelButton = rightActions.createEl('button', {
      cls: 'claudian-cancel-btn',
      text: t('common.cancel'),
      attr: { type: 'button' },
    });
    cancelButton.addEventListener('click', () => this.close());
    this.saveButton = rightActions.createEl('button', {
      cls: 'claudian-save-btn mod-cta',
      text: t('common.save'),
      attr: { type: 'button' },
    });
    this.saveButton.addEventListener('click', () => {
      void this.save();
    });

    this.nameInput.focus();
  }

  onClose(): void {
    this.iconPicker.close(false);
    this.contentEl.empty();
  }

  private refreshProviderDependents(): void {
    const providerId = this.selectedProviderId;
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const snapshot = getChatSettingsSnapshot(this.options.settings, providerId, this.selectedModel || null);
    const envVars = this.options.getEnvironmentVariables?.(providerId);
    const modelOptions = uiConfig.getModelOptions({
      ...snapshot,
      ...(envVars !== undefined ? { environmentVariables: envVars } : {}),
    });

    this.modelSelect.empty();
    const seen = new Set<string>();
    for (const option of modelOptions) {
      if (seen.has(option.value)) continue;
      seen.add(option.value);
      const optEl = this.modelSelect.createEl('option', {
        value: option.value,
        text: option.group ? `${option.group} / ${option.label}` : option.label,
      });
      optEl.value = option.value;
    }

    if (this.selectedModel && !seen.has(this.selectedModel)) {
      const customOpt = this.modelSelect.createEl('option', {
        value: this.selectedModel,
        text: this.selectedModel,
      });
      customOpt.value = this.selectedModel;
      seen.add(this.selectedModel);
    }

    if (!seen.has(this.selectedModel)) {
      this.selectedModel = modelOptions[0]?.value ?? snapshot.model ?? '';
    }
    this.modelSelect.value = this.selectedModel;
    this.modelSelect.disabled = this.saving || this.modelSelect.options.length === 0;

    this.refreshReasoningOptions();
    this.refreshPermissionOptions();
  }

  private refreshReasoningOptions(): void {
    const providerId = this.selectedProviderId;
    const capabilities = ProviderRegistry.getCapabilities(providerId);
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const snapshot = getChatSettingsSnapshot(this.options.settings, providerId, this.selectedModel || null);
    const reasoningOptions = capabilities.reasoningControl === 'none'
      ? []
      : uiConfig.getReasoningOptions(this.selectedModel || snapshot.model, snapshot);

    this.reasoningSelect.empty();
    this.reasoningSelect.createEl('option', {
      value: '',
      text: t('chat.roles.editor.providerDefault'),
    });
    for (const option of reasoningOptions) {
      this.reasoningSelect.createEl('option', {
        value: option.value,
        text: option.label,
      });
    }

    const supported = reasoningOptions.some(option => option.value === this.selectedReasoning);
    if (!supported) {
      this.selectedReasoning = '';
    }
    this.reasoningSelect.value = this.selectedReasoning;
    const hasReasoning = reasoningOptions.length > 0;
    this.reasoningSetting.settingEl.toggleClass('claudian-hidden', !hasReasoning);
    this.reasoningSelect.disabled = this.saving || !hasReasoning;
  }

  private refreshPermissionOptions(): void {
    const providerId = this.selectedProviderId;
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const snapshot = getChatSettingsSnapshot(this.options.settings, providerId, this.selectedModel || null);
    const permissionOptions = uiConfig.getPermissionModeOptions?.(snapshot) ?? [];

    this.permissionSelect.empty();
    this.permissionSelect.createEl('option', {
      value: '',
      text: t('chat.roles.editor.providerDefault'),
    });
    for (const option of permissionOptions) {
      this.permissionSelect.createEl('option', {
        value: option.value,
        text: option.label,
      });
    }

    const supported = permissionOptions.some(option => option.value === this.selectedPermissionMode);
    if (!supported) {
      this.selectedPermissionMode = '';
    }
    this.permissionSelect.value = this.selectedPermissionMode;
    const hasPermissions = permissionOptions.length > 0;
    this.permissionSetting.settingEl.toggleClass('claudian-hidden', !hasPermissions);
    this.permissionSelect.disabled = this.saving || !hasPermissions;
  }

  private async handleDelete(role: RoleRecord): Promise<void> {
    if (this.saving || !this.options.deleteRole) return;
    const confirmed = await confirmDelete(
      this.app,
      t('chat.roles.deleteConfirm', { name: role.name }),
    );
    if (!confirmed) return;
    this.setSaving(true);
    try {
      await this.options.deleteRole();
      this.close();
    } catch {
      this.setSaving(false);
      new Notice(t('chat.roles.errors.delete'));
    }
  }

  private async save(): Promise<void> {
    if (this.saving) return;
    const name = this.nameInput.value.trim().replace(/^@+/, '').trim();
    if (!name) {
      new Notice(t('chat.roles.editor.nameRequired'));
      this.nameInput.focus();
      return;
    }
    const model = (this.modelSelect.value || this.selectedModel).trim();
    if (!model) {
      new Notice(t('chat.roles.editor.modelRequired'));
      this.modelSelect.focus();
      return;
    }

    const icon = this.iconPicker.value;
    const color = this.colorPicker.value;
    const description = this.descInput.value.trim();
    const reasoning = this.reasoningSelect.value.trim();
    const permissionMode = this.permissionSelect.value.trim();

    this.setSaving(true);
    try {
      await this.options.save({
        name,
        description,
        instructions: this.instructionsArea.value,
        providerId: this.providerSelect.value || this.selectedProviderId,
        model,
        ...(reasoning ? { reasoning } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(icon ? { icon } : {}),
        ...(color ? { color } : {}),
      });
      this.close();
    } catch {
      this.setSaving(false);
      new Notice(this.options.role ? t('chat.roles.errors.update') : t('chat.roles.errors.create'));
    }
  }

  private setSaving(saving: boolean): void {
    this.saving = saving;
    this.nameInput.disabled = saving;
    this.descInput.disabled = saving;
    this.iconPicker.setDisabled(saving);
    this.colorPicker.setDisabled(saving);
    this.providerSelect.disabled = saving;
    this.modelSelect.disabled = saving || this.modelSelect.options.length === 0;
    this.reasoningSelect.disabled = saving;
    this.permissionSelect.disabled = saving;
    this.instructionsArea.disabled = saving;
    if (this.deleteButton) this.deleteButton.disabled = saving;
    this.saveButton.disabled = saving;
  }
}
