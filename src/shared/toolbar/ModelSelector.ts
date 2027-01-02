import { setIcon } from 'obsidian';

import type { ProviderUIOption } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';
import { ModelConfigPanel } from '@/shared/toolbar/ModelConfigPanel';
import { nextToolbarId, runToolbarAction, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ModelPickerCallbacks, ModelPickerSettings, ProfileRow } from '@/shared/toolbar/types';

type PickerState =
  | { phase: 'browsing'; providerId: string | null }
  | { phase: 'selecting'; providerId: string | null; model: string }
  | { phase: 'configuring'; model: string };

/** Open on the current configuration. Only the model list needs provider tabs. */
export class ModelSelector {
  private readonly menu: ToolbarMenu;
  private readonly iconSlotEl: HTMLElement;
  private readonly profilesEl: HTMLElement;
  private readonly resetEl: HTMLElement;
  private readonly labelEl: HTMLElement;
  private readonly providersEl: HTMLElement;
  private readonly optionsEl: HTMLElement;
  private readonly panel: ModelConfigPanel;
  private readonly listId = nextToolbarId('model-list');
  #state: PickerState = { phase: 'browsing', providerId: null };
  private readonly callbacks: ModelPickerCallbacks;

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
      onEscape: () => this.#collapse(),
      onOpen: () => {
        if (this.#state.phase !== 'selecting') {
          this.#state = { phase: 'configuring', model: this.callbacks.getSettings().model };
        }
        this.#refresh(true);
      },
    });
    this.menu.menuEl.addClass('claudian-model-popover');
    this.iconSlotEl = this.menu.createChipPart('claudian-toolbar-chip-icon');
    this.labelEl = this.menu.createChipPart('claudian-toolbar-chip-primary claudian-model-label');
    this.providersEl = this.menu.menuEl.createDiv({
      cls: 'claudian-model-column claudian-model-providers',
      attr: { role: 'tablist', 'aria-label': t('chat.modelPicker.provider'), 'aria-orientation': 'vertical' },
    });
    const column = this.menu.menuEl.createDiv({
      cls: 'claudian-model-column claudian-model-options',
    });
    this.optionsEl = column.createDiv();
    this.profilesEl = column.createDiv();
    this.panel = new ModelConfigPanel(
      this.menu, column, callbacks, () => this.updateDisplay(), () => this.#collapse(),
    );
    this.resetEl = column.createDiv();
    this.updateDisplay();
  }

  updateDisplay(): void {
    this.#refresh(this.menu.isOpen);
  }

  #refresh(showMenu: boolean): void {
    const settings = this.callbacks.getSettings();
    const currentModel = settings.model;
    const ui = this.callbacks.getUIConfig();
    const models = ui.getModelOptions({
      ...settings,
      environmentVariables: this.callbacks.getEnvironmentVariables?.(),
    });
    const modelInfo = models.find(m => m.value === currentModel);

    // An unavailable model keeps its session's provider icon rather than the list's first provider.
    const icon = modelInfo?.providerIcon
      ?? ui.getProviderIcon?.()
      ?? (settings.modelUnavailable ? undefined : models[0]?.providerIcon);

    this.iconSlotEl.empty();
    if (icon) {
      createProviderIconSvg(icon, {
        className: 'claudian-model-provider-icon',
        height: 12,
        parent: this.iconSlotEl,
        width: 12,
      });
    }
    const label = modelInfo?.label || (currentModel || settings.modelUnavailable ? t('chat.modelPicker.unavailable') : t('chat.modelPicker.setup'));
    this.labelEl.setText(label);
    const row = this.callbacks.getProfileRow?.() ?? null;
    const name = modelInfo ? t('chat.modelPicker.modelLabel', { label }) : label;
    const { details, available } = this.panel.update(settings, label);
    this.menu.buttonEl.setAttribute('aria-label', [name, ...details].join(', '));
    this.menu.buttonEl.title = modelInfo ? '' : t('chat.modelPicker.guidance');

    const canConfigure = !!row || (!!modelInfo && available);
    // An inline edit can publish before saving. Only expand on the same provider.
    if (this.#state.phase === 'selecting' && this.#state.model === currentModel
      && canConfigure && this.#state.providerId === (modelInfo?.providerId ?? null)) {
      this.#state = { phase: 'configuring', model: currentModel };
    } else if (this.#state.phase === 'configuring' && ((!row && this.#state.model !== currentModel) || !canConfigure)) {
      this.#state = { phase: 'browsing', providerId: null };
    }

    const state = this.#state;
    const configuring = state.phase === 'configuring';
    if (!configuring) this.#renderOptions(models, currentModel, state.providerId);
    this.providersEl.hidden = configuring || !this.providersEl.childElementCount;
    this.profilesEl.hidden = this.resetEl.hidden = !configuring || !row;
    this.menu.menuEl.toggleClass('claudian-model-popover--profile', !!row);
    if (configuring && row && showMenu) this.#renderProfiles(row, settings);
    this.optionsEl.hidden = configuring;
    if (configuring && this.optionsEl.firstChild) this.optionsEl.empty();
    this.menu.menuEl.toggleClass('claudian-model-popover--config', configuring);
    this.panel.expanded = configuring;
    this.menu.restoreFocus();
  }

  #renderProfiles(row: ProfileRow, settings: ModelPickerSettings): void {
    const previous = this.menu.isOpen ? this.profilesEl.querySelector<HTMLElement>('[role="listbox"]') : null;
    const scrollTop = previous?.scrollTop;
    const previousKey = previous?.querySelector<HTMLElement>('[aria-selected="true"]')?.dataset.menuKey;
    this.profilesEl.empty();
    this.resetEl.empty();
    const { options, locked, reset, hint } = row.panel(settings);
    const title = t('settings.tabs.profiles');
    const header = this.profilesEl.createDiv({ cls: 'claudian-toolbar-popover-heading claudian-profile-header' });
    header.createSpan({ text: t('settings.profiles.label') });
    const manage = header.createEl('button', {
      text: t('settings.profiles.manage'),
      attr: { type: 'button', 'data-menu-key': 'manage' },
    });
    setIcon(manage.createSpan(), 'chevron-right');
    manage.addEventListener('click', () => { this.menu.close(true); row.manage(); });
    if (row.name && !options.some(option => option.selected)) {
      const line = this.profilesEl.createDiv({ cls: 'claudian-profile-current', text: row.name });
      if (locked) {
        line.createSpan({ text: t('settings.profiles.locked') });
        setIcon(line.createSpan(), 'lock');
      }
    }
    if (options.length) {
      const list = this.profilesEl.createDiv({
        cls: 'claudian-model-list claudian-profile-options', attr: { role: 'listbox', 'aria-label': title },
      });
      const tabStop = options.find(option => option.selected && option.select) ?? options.find(option => option.select);
      for (const option of options) {
        const { select } = option;
        const button = this.menu.createItem(list, {
          role: 'option', key: 'profile:' + option.id, checked: option.selected,
          tabbable: option === tabStop, label: option.name, detail: option.detail, showCheck: true, cls: 'claudian-model-option',
          onSelect: () => {
            if (select) runToolbarAction(async () => {
              await select();
              this.updateDisplay();
            }, t('chat.modelPicker.changeModelFailed'));
          },
        });
        button.disabled = !select;
        button.setAttribute('aria-label', option.name + ', ' + option.detail);
        if (option.selected && previousKey !== button.dataset.menuKey) {
          // The menu is still hidden during its opening render.
          queueMicrotask(() => {
            if (button.isConnected && this.menu.isOpen) button.scrollIntoView({ block: 'nearest' });
          });
        }
        const detail = button.querySelector<HTMLElement>('.claudian-toolbar-popover-option-detail');
        if (detail && option.icon) {
          detail.prepend(createProviderIconSvg(option.icon, {
            className: 'claudian-profile-icon', parent: detail, dataProvider: option.providerId, width: 11, height: 11,
          }));
        }
      }
      if (scrollTop !== undefined) list.scrollTop = scrollTop;
    }
    this.profilesEl.createDiv({
      cls: 'claudian-toolbar-popover-heading claudian-profile-scope',
      text: t(row.scope === 'schedule' ? 'settings.profiles.thisSchedule' : 'settings.profiles.thisChat'),
    });
    if (hint) this.resetEl.createDiv({ cls: 'claudian-profile-hint', text: hint });
    if (reset) {
      const button = this.resetEl.createEl('button', {
        cls: 'claudian-profile-reset', attr: { type: 'button', 'data-menu-key': 'reset' },
      });
      setIcon(button.createSpan(), 'rotate-ccw');
      button.createSpan({ text: reset.label });
      button.addEventListener('click', () => runToolbarAction(async () => {
        await reset.run();
        this.updateDisplay();
      }, t('chat.modelPicker.changeModelFailed')));
    }
  }

  #renderOptions(allModels: ProviderUIOption[], currentModel: string, browsedProvider: string | null): void {
    // Only a new session's models name their provider; a started session keeps the one it has.
    const providers = new Map<string, ProviderUIOption>();
    for (const model of allModels) {
      if (model.providerId && !providers.has(model.providerId)) providers.set(model.providerId, model);
    }
    const currentProviderId = allModels.find(model => model.value === currentModel)?.providerId;
    const providerId = browsedProvider && providers.has(browsedProvider)
      ? browsedProvider : currentProviderId ?? providers.keys().next().value ?? null;
    this.#renderProviders(providers, providerId);
    const models = providers.size
      ? allModels.filter(model => model.providerId === providerId)
      : allModels;

    this.optionsEl.empty();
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
    const hasSelection = models.some(model => model.value === currentModel);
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

      const selected = model.value === currentModel;
      this.menu.createItem(model.group && groupEl ? groupEl : listEl, {
        role: 'option',
        key: `model:${model.value}`,
        checked: selected,
        // The list is one tab stop: the selected model, or the first when none is.
        tabbable: hasSelection ? selected : index === 0,
        label: model.label,
        detail: model.description,
        cls: 'claudian-model-option',
        showCheck: true,
        onSelect: () => this.#select(model.value, providerId),
      });
    }
  }

  #select(model: string, providerId: string | null): void {
    // Reselecting the published model must supersede a different pick still being saved.
    if (this.#state.phase !== 'selecting' && model === this.callbacks.getSettings().model) {
      this.#state = { phase: 'configuring', model };
      this.updateDisplay();
      return;
    }

    const selection: PickerState = { phase: 'selecting', model, providerId };
    this.#state = selection;
    runToolbarAction(async () => {
      try {
        await this.callbacks.onModelChange(model);
      } finally {
        this.updateDisplay();
        // A rejected or unavailable choice leaves the current list open.
        if (this.#state === selection) {
          this.#state = { phase: 'browsing', providerId: selection.providerId };
        }
      }
    }, t('chat.modelPicker.changeModelFailed'));
  }

  #collapse(): boolean {
    if (this.#state.phase !== 'configuring') return false;
    this.#state = { phase: 'browsing', providerId: null };
    this.updateDisplay();
    this.optionsEl.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    return true;
  }

  /** One icon tab per provider, each named by its provider's display name. */
  #renderProviders(providers: ReadonlyMap<string, ProviderUIOption>, browsedProvider: string | null): void {
    this.providersEl.empty();
    for (const [providerId, model] of providers) {
      const selected = providerId === browsedProvider;
      const name = model.providerLabel ?? providerId;
      const tabEl = this.menu.createItem(this.providersEl, {
        role: 'tab',
        key: `provider:${providerId}`,
        checked: selected,
        tabbable: selected,
        label: name,
        cls: 'claudian-model-provider-tab',
        onSelect: () => {
          if (selected) return;
          // Browsing does not supersede a pending model choice.
          if ('providerId' in this.#state) this.#state.providerId = providerId;
          this.updateDisplay();
        },
      });
      // The tab shows only its icon; the provider's name stays its accessible name.
      tabEl.empty();
      tabEl.title = name;
      tabEl.setAttribute('aria-label', name);
      tabEl.setAttribute('aria-controls', this.listId);
      tabEl.dataset.provider = providerId;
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
