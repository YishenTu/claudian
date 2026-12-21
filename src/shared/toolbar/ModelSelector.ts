import { setIcon } from 'obsidian';

import type { ProviderUIOption } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';
import { ModelConfigPanel } from '@/shared/toolbar/ModelConfigPanel';
import { nextToolbarId, runToolbarAction, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ModelPickerCallbacks, ProfilePicker } from '@/shared/toolbar/types';

type PickerState =
  | { phase: 'profiles' }
  | { phase: 'browsing'; providerId: string | null }
  | { phase: 'selecting'; providerId: string | null; model: string }
  | { phase: 'configuring'; model: string };

/** Open on the current configuration. Only the model list needs provider tabs. */
export class ModelSelector {
  private readonly menu: ToolbarMenu;
  private readonly iconSlotEl: HTMLElement;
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
        this.updateDisplay();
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
    this.panel = new ModelConfigPanel(
      this.menu, column, callbacks, () => this.updateDisplay(), () => this.#collapse(),
      () => {
        this.#state = { phase: 'profiles' };
        this.updateDisplay();
        this.optionsEl.querySelector<HTMLElement>('[role="option"][tabindex="0"]')?.focus();
      },
    );
    this.updateDisplay();
  }

  updateDisplay(): void {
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
      ?? models[0]?.providerIcon;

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
    const name = modelInfo ? t('chat.modelPicker.modelLabel', { label }) : label;
    const { details, available } = this.panel.update(settings, label);
    this.menu.buttonEl.setAttribute('aria-label', [name, ...details].join(', '));
    this.menu.buttonEl.title = modelInfo ? '' : t('chat.modelPicker.guidance');

    // Inline edit can publish before saving. Only expand if the user is still on that provider.
    const row = this.callbacks.getProfileRow?.() ?? null;
    const picker = row && 'select' in row ? row : null;
    this.panel.updateProfile(row);
    this.menu.menuEl.toggleClass('claudian-model-popover--profile', !!row);
    const canConfigure = !!row || (!!modelInfo && available);
    if (this.#state.phase === 'profiles' && !picker) this.#state = { phase: 'configuring', model: currentModel };
    if (this.#state.phase === 'selecting' && this.#state.model === currentModel
      && canConfigure && this.#state.providerId === (modelInfo?.providerId ?? null)) {
      this.#state = { phase: 'configuring', model: currentModel };
    } else if (this.#state.phase === 'configuring' && (this.#state.model !== currentModel || !canConfigure)) {
      this.#state = { phase: 'browsing', providerId: null };
    }

    const state = this.#state;
    const configuring = state.phase === 'configuring';
    if (state.phase === 'profiles') {
      if (picker) this.#renderProfiles(picker);
    } else if (!configuring) {
      this.#renderOptions(models, currentModel, state.providerId);
    }
    this.providersEl.hidden = configuring || state.phase === 'profiles' || !this.providersEl.childElementCount;
    this.optionsEl.hidden = configuring;
    if (configuring && this.optionsEl.firstChild) this.optionsEl.empty();
    this.menu.menuEl.toggleClass('claudian-model-popover--config', configuring);
    this.panel.expanded = configuring;
    this.menu.restoreFocus();
  }

  #renderProfiles(picker: ProfilePicker): void {
    this.optionsEl.empty();
    const header = this.optionsEl.createDiv({ cls: 'claudian-toolbar-popover-heading claudian-profile-header' });
    const action = (icon: string, label: string, run: () => void) => {
      const button = header.createEl('button', {
        attr: { type: 'button', 'aria-label': label, title: label, 'data-menu-key': icon },
      });
      setIcon(button, icon);
      button.addEventListener('click', run);
    };
    action('chevron-left', t('settings.profiles.back'), () => this.#collapse());
    const title = t('settings.tabs.profiles');
    header.createSpan({ text: title });
    action('plus', t('settings.profiles.saveCurrent'), () => { this.menu.close(true); picker.add(); });
    action('sliders-horizontal', t('settings.profiles.manage'), () => { this.menu.close(true); picker.manage(); });
    const list = this.optionsEl.createDiv({ cls: 'claudian-model-list', attr: { role: 'listbox', 'aria-label': title } });
    const options = picker.options();
    const selectedId = picker.current?.id;
    const tabStop = options.find(item => item.id === selectedId && !item.disabled)?.id;
    const state = this.#state;
    for (const option of [...options, undefined]) {
      const name = option?.name ?? t('common.none');
      const detail = option?.detail ?? t('settings.profiles.none');
      const button = this.menu.createItem(list, {
        role: 'option', key: `profile:${option?.id ?? ''}`, checked: option?.id === selectedId,
        tabbable: option?.id === tabStop, label: name, detail, showCheck: true, cls: 'claudian-model-option',
        onSelect: () => runToolbarAction(async () => {
          await picker.select(option?.id);
          if (this.#state === state) this.#collapse();
        }, t('chat.modelPicker.changeModelFailed')),
      });
      button.disabled = !!option?.disabled;
      button.setAttribute('aria-label', `${name}, ${detail}`);
      const slot = button.createSpan({ cls: 'claudian-profile-provider' });
      button.prepend(slot);
      if (option?.icon) createProviderIconSvg(option.icon, {
        className: 'claudian-profile-icon', parent: slot, dataProvider: option.providerId, width: 13, height: 13,
      });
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
    if (this.#state.phase === 'profiles') {
      this.#state = { phase: 'configuring', model: this.callbacks.getSettings().model };
      this.updateDisplay();
      this.menu.menuEl.querySelector<HTMLElement>('[data-menu-key="profiles"]')?.focus();
      return true;
    }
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
