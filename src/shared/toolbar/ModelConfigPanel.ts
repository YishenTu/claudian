import { setIcon } from 'obsidian';

import { DEFAULT_REASONING_VALUE, formatReasoningValueLabel } from '@/core/providers/reasoning';
import type { ProviderServiceTierPolicy, ProviderUIOption } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import { runToolbarAction, type ToolbarMenu } from '@/shared/toolbar/ToolbarMenu';
import type { ModelPickerCallbacks, ModelPickerSettings, ProfileRow } from '@/shared/toolbar/types';

function control(parent: HTMLElement, name: string): HTMLButtonElement {
  return parent.createEl('button', {
    cls: `claudian-config-button claudian-config-${name}`,
    attr: { type: 'button', 'data-menu-key': name },
  });
}

function renderZaps(parent: HTMLElement, count: number): void {
  parent.empty();
  for (let index = 0; index < count; index++) setIcon(parent.createSpan(), 'zap');
}

function createParticles(track: HTMLElement): void {
  const stars = track.createDiv({ cls: 'claudian-effort-stars' });
  const positions = [
    [10, 72], [18, 48], [29, 24], [37, 79], [48, 39], [54, 64], [66, 27], [78, 74],
    [87, 32], [13, 28], [29, 56], [50, 76], [71, 43], [81, 17], [94, 66],
  ];
  positions.forEach(([x, y], index) => {
    const duration = 2.5 + (index % 5) * 0.375;
    stars.createSpan().setCssProps({
      '--star-x': `${x}%`, '--star-y': `${y}%`,
      '--twinkle-delay': `-${index * 0.17}s`,
      '--travel': `${duration}s`, '--phase': `-${duration * (100 - x) / 100}s`,
    });
  });
}

/** Stable controls retain keyboard focus while the model list and settings refresh. */
export class ModelConfigPanel {
  private readonly effortChip: HTMLElement;
  private readonly tierChip: HTMLElement;
  private readonly root: HTMLElement;
  private readonly readout: HTMLElement;
  private readonly back: HTMLButtonElement;
  private readonly caption: HTMLElement;
  private readonly tier: HTMLButtonElement;
  private readonly controls: HTMLElement;
  private readonly range: HTMLElement;
  private readonly dots: HTMLElement;
  private readonly slider: HTMLInputElement;
  private readonly single: HTMLButtonElement;
  private readonly profile: HTMLElement;
  private readonly infinity: HTMLButtonElement;

  constructor(
    menu: ToolbarMenu,
    parent: HTMLElement,
    private readonly callbacks: ModelPickerCallbacks,
    private readonly refresh: () => void,
    showModels: () => void,
    private readonly showProfiles: () => void,
  ) {
    this.effortChip = menu.createChipPart('claudian-toolbar-chip-secondary claudian-thinking-current');
    this.tierChip = menu.createChipPart('claudian-toolbar-chip-secondary claudian-service-tier-indicator');
    this.root = parent.createDiv({ cls: 'claudian-model-config' });
    const fold = this.root.createDiv({ cls: 'claudian-config-fold' });
    const header = fold.createDiv({ cls: 'claudian-config-header' });
    this.back = control(header, 'back');
    this.back.setAttribute('data-menu-default', '');
    this.back.addEventListener('click', showModels);
    setIcon(this.back, 'chevron-left');
    const labels = header.createDiv({ cls: 'claudian-config-labels' });
    this.readout = labels.createDiv({ cls: 'claudian-config-effort' });
    this.caption = labels.createDiv({ cls: 'claudian-config-caption' });
    this.tier = control(header, 'tier');

    this.controls = fold.createDiv({ cls: 'claudian-config-controls' });
    this.range = this.controls.createDiv({ cls: 'claudian-effort-range' });
    this.slider = this.range.createEl('input', {
      cls: 'claudian-effort-slider',
      attr: { type: 'range', min: '0', step: '1', 'aria-label': t('chat.modelPicker.thinking'), 'data-menu-key': 'effort' },
    });
    const track = this.range.createDiv({ cls: 'claudian-effort-track' });
    createParticles(track.createDiv({ cls: 'claudian-effort-fill' }));
    this.dots = track.createDiv({ cls: 'claudian-effort-dots' });
    this.range.createDiv({ cls: 'claudian-effort-thumb' });
    this.single = control(this.controls, 'single');
    this.infinity = control(this.controls, 'infinity');
    setIcon(this.infinity, 'infinity');
    this.profile = fold.createDiv();
  }

  updateProfile(row: ProfileRow | null): void {
    if (!row) {
      this.profile.empty();
      return;
    }
    const editable = 'select' in row;
    const tag = editable ? 'button' : 'div';
    let element = this.profile.firstElementChild as HTMLElement | null;
    if (element?.localName !== tag) {
      this.profile.empty();
      element = this.profile.createEl(tag, { cls: 'claudian-profile-row' });
      element.createSpan({ text: t('settings.profiles.label') });
      element.append(' ');
      element.createSpan({ cls: 'claudian-profile-value' });
      if (editable) {
        element.setAttribute('type', 'button');
        element.dataset.menuKey = 'profiles';
        element.addEventListener('click', this.showProfiles);
        setIcon(element.createSpan({ cls: 'claudian-toolbar-chip-chevron' }), 'chevron-right');
      }
    }
    element.toggleClass('claudian-profile-row--active', !!row.current);
    element.querySelector('.claudian-profile-value')!.textContent = row.current?.name ?? t('common.none');
  }

  set expanded(value: boolean) {
    if (this.root.hasAttribute('inert') === !value) return;
    this.root.toggleAttribute('inert', !value);
    this.root.setAttribute('aria-hidden', String(!value));
    if (value) this.back.focus({ preventScroll: true });
  }

  /** Return the descriptions for the chip, even when the panel is folded away. */
  update(settings: ModelPickerSettings, modelLabel: string): { details: string[]; available: boolean } {
    this.caption.setText(modelLabel);
    this.back.title = t('chat.modelPicker.changeModel', { label: modelLabel });
    this.back.setAttribute('aria-label', this.back.title);
    const ui = this.callbacks.getUIConfig();
    const details: string[] = [];
    const options = this.callbacks.getCapabilities().reasoningControl === 'none'
      ? [] : ui.getReasoningOptions(settings.model, settings);
    // Some providers include the saved preference in their default. Prefer High when offered.
    const defaultValue = options.find(option => option.value === DEFAULT_REASONING_VALUE)?.value
      ?? (options.length ? ui.getDefaultReasoningValue(settings.model, settings) : null);
    const hidden = !options.length || (options.length === 1 && options[0].value === defaultValue);
    this.controls.hidden = this.readout.hidden = hidden;
    this.effortChip.toggleClass('claudian-hidden', hidden);
    if (hidden) {
      this.effortChip.empty();
      delete this.root.dataset.effort;
    } else {
      details.push(this.#updateEffort(settings, options, defaultValue));
    }

    const policy = this.callbacks.onServiceTierChange && ui.getServiceTierToggle?.(settings);
    this.tier.hidden = !policy;
    this.tierChip.toggleClass('claudian-hidden', policy?.selection.kind !== 'accelerated');
    this.tierChip.empty();
    if (policy) {
      this.#updateTier(policy);
      if (policy.selection.kind === 'accelerated') {
        const { option } = policy.selection;
        renderZaps(this.tierChip, option.level);
        details.push(option.isFast ? t('chat.modelPicker.fastActive') : t('chat.modelPicker.speedActive', { label: option.label }));
      }
    }
    return { details, available: !hidden || !!policy };
  }

  #updateEffort(settings: ModelPickerSettings, options: ProviderUIOption[], defaultValue: string | null): string {
    const { model, reasoning } = settings;
    const current = options.find(option => option.value === reasoning);
    const label = current?.label ?? (reasoning ? formatReasoningValueLabel(reasoning) : t('chat.modelPicker.defaultEffort'));
    this.effortChip.setText(label);
    this.effortChip.dataset.effort = current?.effortStyle ?? '';

    const stops = options.filter(option => option.effortStyle !== 'infinity');
    const toggle = options.find(option => option.effortStyle === 'infinity');
    const active = current?.effortStyle === 'infinity';
    const returnValue = active ? this.callbacks.getEffortReturnPoints().get(model) : undefined;
    const resume = stops.find(stop => stop.value === returnValue)
      ?? stops.find(stop => stop.value === defaultValue) ?? stops.at(-1);
    this.infinity.hidden = !toggle;
    if (toggle) {
      this.infinity.setAttribute('aria-label', toggle.ariaLabel ?? toggle.label);
      this.infinity.title = toggle.description || toggle.ariaLabel || toggle.label;
      this.infinity.setAttribute('aria-pressed', String(active));
      this.infinity.disabled = active && !resume;
      this.infinity.onclick = () => {
        if (current && !active) this.callbacks.getEffortReturnPoints().set(model, current.value);
        this.#save(active ? resume?.value : toggle.value);
      };
    }

    this.single.hidden = stops.length !== 1;
    if (stops.length === 1) {
      this.single.setText(stops[0].label);
      this.single.disabled = current === stops[0];
      this.single.onclick = () => this.#save(stops[0].value);
    }
    this.range.hidden = stops.length < 2;
    if (stops.length > 1) {
      this.slider.max = String(stops.length - 1);
      const choice = active ? resume : current;
      const index = choice ? stops.indexOf(choice) : -1;
      this.slider.value = String(index >= 0 ? index : stops.length - 1);
      if (this.dots.childElementCount !== stops.length) {
        this.dots.empty();
        stops.forEach(() => this.dots.createSpan());
      }
      this.#bindSlider(stops, active || !current);
    }
    this.#preview(current ?? { label, value: reasoning ?? '' });
    return t('chat.modelPicker.effortLabel', { label: current?.ariaLabel ?? label });
  }

  #bindSlider(stops: ProviderUIOption[], outsideRange: boolean): void {
    const slider = this.slider;
    const commit = () => {
      // The following click must not commit a second time after a native change.
      slider.onclick = null;
      this.#save(stops[slider.valueAsNumber].value);
    };
    slider.oninput = () => this.#preview(stops[slider.valueAsNumber]);
    slider.onchange = commit;
    // The native control emits no change for its existing stop. From ∞ or a stale saved
    // value, clicking that stop or pressing a key at the limit still selects a finite effort.
    slider.onclick = outsideRange ? commit : null;
    slider.onkeydown = outsideRange ? event => {
      const atStart = slider.value === slider.min && ['Home', 'ArrowDown', 'ArrowLeft'].includes(event.key);
      const atEnd = slider.value === slider.max && ['End', 'ArrowUp', 'ArrowRight'].includes(event.key);
      if (atStart || atEnd) commit();
    } : null;
  }

  #preview(option: ProviderUIOption): void {
    const name = option.ariaLabel ?? option.label;
    this.root.dataset.effort = option.effortStyle ?? '';
    this.readout.setText(name);
    this.slider.setAttribute('aria-valuetext', name);
    if (option.description) this.slider.setAttribute('aria-description', option.description);
    else this.slider.removeAttribute('aria-description');
    if (this.range.hidden) return;
    const index = this.slider.valueAsNumber;
    const fraction = index / Number(this.slider.max);
    // Native range thumbs travel between half-thumb insets.
    this.range.setCssProps({ '--effort-position': `calc(${fraction * 100}% + ${15 - 30 * fraction}px)` });
    Array.from(this.dots.children).forEach((dot, i) => dot.classList.toggle('is-filled', i <= index));
  }

  #updateTier(policy: ProviderServiceTierPolicy): void {
    const { selection, standard } = policy;
    const current = selection.option.label;
    const level = selection.kind === 'accelerated' ? selection.option.level : 0;
    renderZaps(this.tier, level || 1);
    this.tier.toggleClass('is-active', level > 0);
    if (policy.kind === 'fast-switch') {
      this.tier.setAttribute('role', 'switch');
      this.tier.setAttribute('aria-checked', String(level > 0));
      this.tier.setAttribute('aria-label', t('chat.modelPicker.fast'));
      this.tier.title = [t('chat.modelPicker.fastLabel', { label: current }), policy.fast.description].filter(Boolean).join('\n');
      this.tier.onclick = () => this.#save(undefined, level ? standard.value : policy.fast.value);
    } else {
      const next = policy.accelerated[level] ?? standard;
      const label = `${t('chat.modelPicker.speed')} ${current} → ${next.label}`;
      this.tier.removeAttribute('role');
      this.tier.removeAttribute('aria-checked');
      this.tier.setAttribute('aria-label', label);
      this.tier.title = [label, next.description].filter(Boolean).join('\n');
      this.tier.onclick = () => this.#save(undefined, next.value);
    }
  }

  #save(effort?: string, tier?: string): void {
    runToolbarAction(async () => {
      try {
        if (effort !== undefined) await this.callbacks.onEffortLevelChange(effort);
        else if (tier !== undefined) await this.callbacks.onServiceTierChange?.(tier);
      } finally {
        this.refresh();
      }
    }, effort !== undefined ? t('chat.modelPicker.changeEffortFailed') : t('chat.modelPicker.changeTierFailed'));
  }
}
