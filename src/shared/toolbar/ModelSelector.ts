import { setIcon } from 'obsidian';

import type { ProviderUIOption } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';
import { nextToolbarId, runToolbarAction, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ModelPickerCallbacks, ModelPickerRoleOption } from '@/shared/toolbar/types';

const ROLES_RAIL_TAB = '__roles__';

/** A section of the model menu plus a matching detail on the model button. */
export interface ModelMenuPart {
  readonly chipEl: HTMLElement;
  readonly sectionEl: HTMLElement;
  readonly menu: ToolbarMenu;
  /** Shows or hides this part's section; the parts column hides while no section shows. */
  showSection(visible: boolean): void;
  /** Sets this part's phrase in the model button's accessible name; null omits it. */
  describe(text: string | null): void;
  /** False while the menu browses another provider's models, so no current-model setting shows as chosen. */
  showsCurrentModel(): boolean;
}

/**
 * Model button: model, reasoning and fast mode on one chip, with one menu for all three.
 * The menu lays its columns side by side: providers (only while a new session can still pick one),
 * models, then the attached parts.
 */
export class ModelSelector {
  private readonly menu: ToolbarMenu;
  private readonly roleBadgeEl: HTMLElement;
  private readonly iconSlotEl: HTMLElement;
  private readonly labelEl: HTMLElement;
  private readonly railEl: HTMLElement;
  private readonly unifiedBtnEl: HTMLButtonElement | null;
  private readonly railDividerEl: HTMLElement | null;
  private readonly providersEl: HTMLElement;
  private readonly optionsEl: HTMLElement;
  private readonly partsEl: HTMLElement;
  private readonly listId = nextToolbarId('model-list');
  private readonly partRefreshers: Array<() => void> = [];
  private readonly partDescriptions = new Map<string, string | null>();
  private modelDescription = '';
  /** The provider whose models the list shows; it changes no setting until a model is picked. */
  #browsedProviderId: string | null = null;
  /** Whether the list shows the current model's provider; the parts apply to that model only. */
  #showsCurrentModel = true;
  private callbacks: ModelPickerCallbacks;

  constructor(
    parentEl: HTMLElement,
    callbacks: ModelPickerCallbacks,
    menuGroup?: ToolbarMenuGroup,
    /** See `ToolbarMenu`'s `floatingLayer`. */
    floatingLayer?: HTMLElement,
  ) {
    this.callbacks = callbacks;
    this.menu = new ToolbarMenu(parentEl, {
      anchorCls: 'claudian-toolbar-chip-anchor--model claudian-model-selector',
      buttonCls: 'claudian-model-btn',
      menuLabel: t('chat.modelPicker.options'),
      popupRole: 'dialog',
      closeOnSelect: false,
      group: menuGroup,
      floatingLayer,
      onOpen: () => {
        const hasSelectedRole = this.callbacks.getRoleOptions?.().some(role => role.selected) ?? false;
        this.#browsedProviderId = hasSelectedRole ? ROLES_RAIL_TAB : null;
        this.updateDisplay();
        this.renderOptions();
        this.#refreshParts();
      },
    });
    this.menu.menuEl.addClass('claudian-model-popover');
    this.roleBadgeEl = this.menu.createChipPart('claudian-model-role-badge claudian-hidden');
    this.iconSlotEl = this.menu.createChipPart('claudian-toolbar-chip-icon');
    this.labelEl = this.menu.createChipPart('claudian-toolbar-chip-primary claudian-model-label');
    this.railEl = this.menu.menuEl.createDiv({ cls: 'claudian-model-rail' });
    if (this.callbacks.onOpenUnifiedPicker) {
      this.unifiedBtnEl = this.railEl.createEl('button', {
        cls: 'claudian-model-unified-btn',
        attr: {
          type: 'button',
          'aria-label': t('chat.modelPicker.openUnified'),
          title: t('chat.modelPicker.openUnified'),
        },
      });
      setIcon(this.unifiedBtnEl, 'layout-grid');
      this.unifiedBtnEl.addEventListener('click', () => {
        this.menu.close(false);
        this.callbacks.onOpenUnifiedPicker?.();
      });
      this.railDividerEl = this.railEl.createDiv({ cls: 'claudian-model-rail-divider claudian-hidden' });
    } else {
      this.unifiedBtnEl = null;
      this.railDividerEl = null;
    }
    this.providersEl = this.railEl.createDiv({
      cls: 'claudian-model-column claudian-model-providers',
      attr: { role: 'tablist', 'aria-label': t('chat.modelPicker.provider'), 'aria-orientation': 'vertical' },
    });
    this.optionsEl = this.menu.menuEl.createDiv({
      cls: 'claudian-model-column claudian-model-options',
    });
    this.partsEl = this.menu.menuEl.createDiv({ cls: 'claudian-model-column claudian-model-parts claudian-hidden' });
    this.updateDisplay();
    this.renderOptions();
  }

  /** Lets the reasoning and service-tier controls share this button and menu. */
  attachPart(key: string, chipCls: string, refresh: () => void): ModelMenuPart {
    this.partRefreshers.push(refresh);
    this.partDescriptions.set(key, null);
    const sectionEl = this.partsEl.createDiv({ cls: 'claudian-toolbar-popover-section claudian-hidden' });
    return {
      chipEl: this.menu.createChipPart(chipCls),
      sectionEl,
      menu: this.menu,
      showSection: (visible) => {
        sectionEl.toggleClass('claudian-hidden', !visible);
        const anyVisible = Array.from(this.partsEl.children).some(el => !el.hasClass('claudian-hidden'));
        this.partsEl.toggleClass('claudian-hidden', !anyVisible);
      },
      describe: (text) => {
        this.partDescriptions.set(key, text);
        this.#updateAccessibleName();
      },
      showsCurrentModel: () => this.#showsCurrentModel,
    };
  }

  #getAvailableModels() {
    const settings = this.callbacks.getSettings();
    const uiConfig = this.callbacks.getUIConfig();
    return uiConfig.getModelOptions({
      ...settings,
      environmentVariables: this.callbacks.getEnvironmentVariables?.(),
    });
  }

  /** The name carries every value the chip shows, including ones narrow layouts hide. */
  #updateAccessibleName(): void {
    const parts = [this.modelDescription];
    for (const description of this.partDescriptions.values()) {
      if (description) parts.push(description);
    }
    this.menu.buttonEl.setAttribute('aria-label', parts.join(', '));
  }

  updateDisplay() {
    if (!this.menu.isOpen) {
      this.#browsedProviderId = null;
    }
    const settings = this.callbacks.getSettings();
    const currentModel = settings.model;
    const activeProviderId = settings.providerId;
    const models = this.#getAvailableModels();
    const modelInfo = (
      activeProviderId
        ? models.find(m => m.value === currentModel && (!m.providerId || m.providerId === activeProviderId))
        : undefined
    ) ?? models.find(m => m.value === currentModel);

    // An unavailable model keeps its session's provider icon rather than the list's first provider.
    const icon = modelInfo?.providerIcon
      ?? this.callbacks.getUIConfig().getProviderIcon?.()
      ?? models[0]?.providerIcon;

    const activeRole = this.callbacks.getActiveRoleBadge?.() ?? null;
    this.roleBadgeEl.empty();
    if (activeRole) {
      this.roleBadgeEl.removeClass('claudian-hidden');
      const roleIconEl = this.roleBadgeEl.createSpan({
        cls: activeRole.iconClassName
          ? `claudian-model-role-icon ${activeRole.iconClassName}`
          : 'claudian-model-role-icon',
        attr: { 'aria-hidden': 'true' },
      });
      setIcon(roleIconEl, activeRole.icon ?? 'sparkles');
      this.roleBadgeEl.createSpan({ cls: 'claudian-model-role-name', text: activeRole.name });
      this.roleBadgeEl.createSpan({ cls: 'claudian-model-role-sep', text: '·', attr: { 'aria-hidden': 'true' } });
    } else {
      this.roleBadgeEl.addClass('claudian-hidden');
    }

    this.iconSlotEl.empty();
    if (icon) {
      createProviderIconSvg(icon, {
        className: 'claudian-model-provider-icon',
        height: 12,
        parent: this.iconSlotEl,
        width: 12,
      });
    }
    const label = modelInfo?.label || (currentModel ? t('chat.modelPicker.unavailable') : t('chat.modelPicker.setup'));
    this.labelEl.setText(label);
    const baseDescription = modelInfo ? t('chat.modelPicker.modelLabel', { label }) : label;
    this.modelDescription = activeRole
      ? `${t('chat.roles.chipLabel', { name: activeRole.name })}, ${baseDescription}`
      : baseDescription;
    this.#updateAccessibleName();
    this.menu.buttonEl.title = modelInfo ? '' : t('chat.modelPicker.guidance');
  }

  #refreshParts(): void {
    for (const refresh of this.partRefreshers) refresh();
  }

  renderOptions() {
    const settings = this.callbacks.getSettings();
    const currentModel = settings.model;
    const activeProviderId = settings.providerId;
    const allModels = this.#getAvailableModels();
    const providers = new Map<string, ProviderUIOption>();
    for (const model of allModels) {
      if (model.providerId && !providers.has(model.providerId)) providers.set(model.providerId, model);
    }
    const currentProviderId = (
      activeProviderId && providers.has(activeProviderId)
        ? activeProviderId
        : undefined
    ) ?? allModels.find(model => model.value === currentModel)?.providerId;
    const roleOptions = this.callbacks.getRoleOptions?.() ?? [];
    const hasSelectedRole = roleOptions.some(role => role.selected);
    const showRolesRailTab = providers.size > 0 && roleOptions.length > 0;
    const isBrowsedValid = this.#browsedProviderId === ROLES_RAIL_TAB
      ? showRolesRailTab
      : Boolean(this.#browsedProviderId && providers.has(this.#browsedProviderId));
    if (!isBrowsedValid) {
      this.#browsedProviderId = (showRolesRailTab && hasSelectedRole)
        ? ROLES_RAIL_TAB
        : (currentProviderId ?? providers.keys().next().value ?? null);
    }
    this.#renderProviders({ providers, currentProviderId, showRolesRailTab });
    const isRolesOnlyView = showRolesRailTab && this.#browsedProviderId === ROLES_RAIL_TAB;
    this.#setShowsCurrentModel(!providers.size || isRolesOnlyView || this.#browsedProviderId === currentProviderId);

    this.optionsEl.empty();
    if (isRolesOnlyView) {
      this.#renderRoleSection(roleOptions, hasSelectedRole, { listId: this.listId, omitDivider: true });
      this.menu.restoreFocus();
      return;
    }

    const models = providers.size
      ? allModels.filter(model => model.providerId === this.#browsedProviderId)
      : allModels;
    const visibleRoles = providers.size > 0
      ? roleOptions.filter(role => !role.providerId || role.providerId === this.#browsedProviderId)
      : roleOptions;
    if (visibleRoles.length > 0) {
      this.#renderRoleSection(visibleRoles, hasSelectedRole, { omitDivider: false });
    }

    const headingId = nextToolbarId('heading');
    this.optionsEl.createDiv({ cls: 'claudian-toolbar-popover-heading', text: t('chat.modelPicker.model'), attr: { id: headingId } });
    if (!models.length) {
      this.optionsEl.createDiv({
        cls: 'claudian-toolbar-popover-empty',
        text: t('chat.modelPicker.empty'),
        attr: { role: 'status' },
      });
    }

    const listEl = models.length
      ? this.optionsEl.createDiv({
        cls: 'claudian-model-list',
        attr: { id: this.listId, role: 'listbox', 'aria-labelledby': headingId },
      })
      : null;
    // Ungrouped models sit directly in the list; each upstream group gets a labelled group.
    let groupEl: HTMLElement | null = null;
    let lastGroup: string | undefined;
    const hasSelection = !hasSelectedRole && models.some(model => (
      model.value === currentModel
      && (!model.providerId || !currentProviderId || model.providerId === currentProviderId)
    ));
    for (const [index, model] of models.entries()) {
      if (!listEl) break;
      if (model.group && model.group !== lastGroup) {
        const groupHeadingId = nextToolbarId('heading');
        groupEl = listEl.createDiv({
          cls: 'claudian-toolbar-popover-group',
          attr: { role: 'group', 'aria-labelledby': groupHeadingId },
        });
        groupEl.createDiv({
          cls: 'claudian-toolbar-popover-heading claudian-model-group',
          text: model.group,
          attr: { id: groupHeadingId },
        });
      }
      lastGroup = model.group;

      const selected = !hasSelectedRole
        && model.value === currentModel
        && (!model.providerId || !currentProviderId || model.providerId === currentProviderId);
      const itemEl = this.menu.createItem(model.group && groupEl ? groupEl : listEl, {
        role: 'option',
        key: `model:${model.value}`,
        checked: selected,
        // The list is one tab stop: the selected model, or the first when no visible role is selected.
        tabbable: hasSelection ? selected : (!hasSelection && !visibleRoles.length && index === 0),
        label: model.label,
        detail: model.description,
        cls: 'claudian-model-option',
        title: model.description,
        showCheck: true,
        onSelect: () => {
          runToolbarAction(async () => {
            if (model.providerId && this.callbacks.onProviderModelChange) {
              await this.callbacks.onProviderModelChange(model.providerId, model.value);
            } else {
              await this.callbacks.onModelChange(model.value);
            }
            if (model.providerId) {
              this.#browsedProviderId = model.providerId;
            }
            this.updateDisplay();
            this.renderOptions();
            this.#refreshParts();
          }, t('chat.modelPicker.changeModelFailed'));
        },
      });
      // The model's name is the option's name; its title already carries the description.
      itemEl.querySelector('.claudian-toolbar-popover-option-detail')?.setAttribute('aria-hidden', 'true');
    }
    this.menu.restoreFocus();
  }

  /**
   * While another provider is browsed, the parts show no current-model setting as chosen and
   * cannot change it, since they apply to the model in use.
   */
  #setShowsCurrentModel(shows: boolean): void {
    if (shows) this.partsEl.removeAttribute('inert');
    else this.partsEl.setAttribute('inert', '');
    this.partsEl.toggleClass('claudian-model-parts--inert', !shows);
    if (shows === this.#showsCurrentModel) return;
    this.#showsCurrentModel = shows;
    for (const refresh of this.partRefreshers) refresh();
  }

  #renderRoleSection(
    roleOptions: readonly ModelPickerRoleOption[],
    hasSelectedRole: boolean,
    options: { listId?: string; omitDivider?: boolean } = {},
  ): void {
    const rolesHeadingId = nextToolbarId('roles-heading');
    this.optionsEl.createDiv({
      cls: 'claudian-toolbar-popover-heading',
      text: t('chat.unifiedPicker.sections.roles'),
      attr: { id: rolesHeadingId },
    });
    const listAttr: Record<string, string> = { role: 'listbox', 'aria-labelledby': rolesHeadingId };
    if (options.listId) listAttr.id = options.listId;
    const rolesListEl = this.optionsEl.createDiv({
      cls: 'claudian-model-list claudian-model-role-list',
      attr: listAttr,
    });
    const hasSelectedVisibleRole = roleOptions.some(role => role.selected);
    for (const [index, roleOpt] of roleOptions.entries()) {
      const itemEl = this.menu.createItem(rolesListEl, {
        role: 'option',
        key: `role:${roleOpt.id}`,
        checked: roleOpt.selected,
        tabbable: hasSelectedVisibleRole ? roleOpt.selected : index === 0,
        leadingIcon: roleOpt.icon ?? 'sparkles',
        label: roleOpt.name,
        detail: roleOpt.detail,
        cls: 'claudian-model-option claudian-model-role-option',
        title: roleOpt.detail,
        showCheck: true,
        onSelect: () => {
          runToolbarAction(async () => {
            await this.callbacks.onSelectRole?.(roleOpt.id);
            if (this.#browsedProviderId !== ROLES_RAIL_TAB) {
              this.#browsedProviderId = roleOpt.providerId ?? null;
            }
            this.updateDisplay();
            this.renderOptions();
            this.#refreshParts();
          }, t('chat.modelPicker.changeModelFailed'));
        },
      });
      if (roleOpt.iconClassName) {
        const iconEl = itemEl.querySelector('.claudian-toolbar-popover-option-icon');
        if (iconEl) {
          for (const cls of roleOpt.iconClassName.split(/\s+/).filter(Boolean)) iconEl.addClass(cls);
        }
      }
      itemEl.querySelector('.claudian-toolbar-popover-option-detail')?.setAttribute('aria-hidden', 'true');
    }
    if (hasSelectedRole) {
      this.menu.createItem(rolesListEl, {
        role: 'option',
        key: 'role:none',
        checked: false,
        tabbable: false,
        leadingIcon: 'x',
        label: t('chat.roles.noRole'),
        cls: 'claudian-model-option claudian-model-role-clear',
        onSelect: () => {
          runToolbarAction(async () => {
            await this.callbacks.onSelectRole?.(null);
            this.#browsedProviderId = null;
            this.optionsEl.scrollTop = 0;
            this.updateDisplay();
            this.renderOptions();
            this.#refreshParts();
          }, t('chat.modelPicker.changeModelFailed'));
        },
      });
    }
    if (!options.omitDivider) {
      this.optionsEl.createDiv({ cls: 'claudian-model-section-divider', attr: { 'aria-hidden': 'true' } });
    }
  }

  /** One icon tab per provider (plus an all-roles tab when roles exist), each named clearly. */
  #renderProviders({
    providers,
    currentProviderId,
    showRolesRailTab,
  }: {
    providers: ReadonlyMap<string, ProviderUIOption>;
    currentProviderId?: string;
    showRolesRailTab: boolean;
  }): void {
    this.providersEl.empty();
    const hasProviders = providers.size > 0;
    this.providersEl.toggleClass('claudian-hidden', !hasProviders);
    this.railDividerEl?.toggleClass('claudian-hidden', !hasProviders);
    this.railEl.toggleClass('claudian-model-rail--with-providers', hasProviders);
    this.railEl.toggleClass('claudian-hidden', !hasProviders && !this.unifiedBtnEl);
    if (showRolesRailTab) {
      const selected = this.#browsedProviderId === ROLES_RAIL_TAB;
      const label = t('chat.unifiedPicker.sections.roles');
      const rolesTabEl = this.menu.createItem(this.providersEl, {
        role: 'tab',
        key: 'roles',
        checked: selected,
        tabbable: selected,
        label,
        cls: 'claudian-model-provider-tab claudian-model-roles-tab',
        title: label,
        onSelect: () => {
          if (this.#browsedProviderId === ROLES_RAIL_TAB) return;
          this.#browsedProviderId = ROLES_RAIL_TAB;
          this.optionsEl.scrollTop = 0;
          this.renderOptions();
        },
      });
      rolesTabEl.empty();
      rolesTabEl.setAttribute('aria-label', label);
      rolesTabEl.setAttribute('aria-controls', this.listId);
      rolesTabEl.dataset.provider = ROLES_RAIL_TAB;
      const iconEl = rolesTabEl.createSpan({ cls: 'claudian-model-provider-tile' });
      setIcon(iconEl, 'sparkles');
    }
    for (const [providerId, model] of providers) {
      const isCurrentProvider = providerId === currentProviderId;
      const selected = providerId === this.#browsedProviderId;
      const name = model.providerLabel ?? providerId;
      const tabEl = this.menu.createItem(this.providersEl, {
        role: 'tab',
        key: `provider:${providerId}`,
        checked: selected,
        tabbable: selected,
        label: name,
        cls: isCurrentProvider
          ? 'claudian-model-provider-tab is-current-provider'
          : 'claudian-model-provider-tab',
        title: name,
        onSelect: () => {
          if (this.#browsedProviderId === providerId) return;
          this.#browsedProviderId = providerId;
          this.optionsEl.scrollTop = 0;
          this.renderOptions();
        },
      });
      // The tab shows only its icon; the provider's name stays its accessible name.
      tabEl.empty();
      tabEl.setAttribute('aria-label', name);
      tabEl.setAttribute('aria-controls', this.listId);
      tabEl.dataset.provider = providerId;
      if (isCurrentProvider) {
        tabEl.dataset.currentProvider = 'true';
      }
      const iconEl = tabEl.createSpan({ cls: 'claudian-model-provider-tile' });
      const icon = model.providerIcon ?? this.callbacks.getUIConfig().getProviderIcon?.();
      if (icon) {
        createProviderIconSvg(icon, {
          className: 'claudian-model-provider-icon',
          height: 13,
          parent: iconEl,
          width: 13,
        });
      }
    }
  }
}
