import { type App, Notice, setIcon } from 'obsidian';

import type { ClaudianSettings } from '@/core/types';
import { type ProfileInput, ProfileNameError, type Profiles, type ProfileSetup } from '@/core/types/Profile';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';
import { EditorModal, FieldError } from '@/shared/modals/EditorModal';
import { describeProfile, profileChoices, profileModelLabel, profileModels } from '@/shared/profiles/profileOptions';

interface ProfileEditorHost {
  app: App;
  settings: Readonly<ClaudianSettings>;
  profiles: Profiles;
}

const recordOf = (initial?: ProfileInput | ProfileSetup) => initial && 'name' in initial ? initial : undefined;

/** Laid out as the composer the profile sets up: its prompt is the message, over the model, effort and permission mode. */
export class ProfileEditor extends EditorModal {
  constructor(
    private readonly host: ProfileEditorHost,
    private readonly initial?: ProfileInput | ProfileSetup,
    private readonly onSaved?: () => void,
  ) {
    super(host.app, t(recordOf(initial)?.id ? 'settings.profiles.title' : 'settings.profiles.add'), 'claudian-profile-modal');
  }

  onOpen(): void {
    const { initial, contentEl } = this;
    const record = recordOf(initial);
    const head = contentEl.createDiv({ cls: 'claudian-profile-head' });
    const tile = head.createDiv({ cls: 'claudian-profile-tile', attr: { 'aria-hidden': 'true' } });
    const about = head.createDiv({ cls: 'claudian-profile-about' });
    const nameLabel = t('settings.profiles.name');
    const input = about.createEl('input', {
      cls: 'claudian-plain-field claudian-profile-name', attr: { type: 'text', 'aria-label': nameLabel, placeholder: nameLabel },
    });
    input.value = record?.name ?? '';
    const nameError = new FieldError(input, about);
    const description = this.#text(about, t('settings.profiles.description'), record?.description, 'claudian-profile-description');

    const composer = contentEl.createDiv({ cls: 'claudian-profile-composer' });
    const prompt = this.#text(composer, t('settings.profiles.prompt'), record?.prompt, 'claudian-profile-prompt');
    prompt.setAttribute('aria-description', t('settings.profiles.hint'));
    const bar = composer.createDiv({ cls: 'claudian-profile-bar' });
    contentEl.createDiv({ cls: 'claudian-editor-note', text: t('settings.profiles.hint'), attr: { 'aria-hidden': 'true' } });

    const { settings } = this.host;
    const models = profileModels(settings);
    const current = initial && describeProfile(settings, initial, models);
    const { select: model, icon: modelIcon } = this.#picker(bar, t('chat.modelPicker.model'));
    if (current && !current.setup) model.createEl('option', { text: current.detail, value: '' });
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const [index, option] of models.entries()) {
      let group = groups.get(option.providerId);
      if (!group) {
        group = model.createEl('optgroup', { attr: { label: option.providerLabel ?? '' } });
        groups.set(option.providerId, group);
      }
      const item = group.createEl('option', { text: profileModelLabel(option, option.providerLabel), value: String(index) });
      item.selected = option.providerId === current?.setup?.providerId && option.value === current?.setup?.model;
    }
    if (!model.options.length) {
      model.createEl('option', { text: t('chat.modelPicker.empty'), value: '' });
      model.disabled = true;
    }

    const effort = this.#choice(bar, t('settings.profiles.effort'));
    const permission = this.#choice(bar, t('chat.permissionMode.label'));
    permission.el.addClass('claudian-profile-permission');
    setIcon(permission.icon, 'shield-check');
    const drawEffort = () => drawLevel(effort.icon, effort.select.selectedIndex, effort.select.options.length);
    effort.select.addEventListener('change', drawEffort);
    const selectedModel = () => model.value ? models[Number(model.value)] : undefined;
    let previousProvider: string | undefined;
    const updateChoices = (initialSetup?: ReturnType<typeof profileChoices> | null) => {
      const selected = selectedModel();
      const setup = initialSetup ?? (selected && profileChoices(settings, selected.providerId, selected.value));
      // An unavailable profile has no setup to show, but a replacement model must still keep its choices.
      const next = setup ?? initial;
      const keeps = (options: readonly { value: string }[] | undefined, value: string) =>
        next?.providerId === previousProvider && !!options?.some(option => option.value === value);
      effort.update(setup?.efforts ?? [], keeps(setup?.efforts, effort.value()) ? effort.value() : next?.reasoning);
      permission.update(setup?.modes ?? [], keeps(setup?.modes, permission.value()) ? permission.value() : next?.permissionMode);
      previousProvider = next?.providerId;
      drawEffort();
      // A closed menu reads out only the option, not the group that names its provider.
      model.setAttribute('aria-description', selected?.providerLabel ?? '');
      const logo = selected ? selected.providerIcon : current?.icon;
      for (const [parent, size] of [[tile, 26], [modelIcon, 14]] as const) {
        parent.empty();
        if (logo) {
          createProviderIconSvg(logo, {
            width: size, height: size, parent, className: 'claudian-profile-icon', dataProvider: selected?.providerId ?? initial?.providerId,
          });
        }
      }
    };
    updateChoices(current?.setup);
    model.addEventListener('change', () => updateChoices());
    const submit = async () => {
      const selected = selectedModel();
      const selection = selected ? {
        providerId: selected.providerId, model: selected.value,
        reasoning: effort.value() || null, permissionMode: permission.value() || null,
      } : initial;
      if (!selection) return;
      saveButton.disabled = true;
      try {
        await this.host.profiles.save({
          ...selection, id: record?.id, name: input.value, description: description.value, prompt: prompt.value,
        });
      } catch (cause) {
        saveButton.disabled = false;
        if (cause instanceof ProfileNameError) {
          nameError.show(t(cause.reason === 'duplicate' ? 'settings.profiles.duplicateName' : 'settings.profiles.required'));
        } else {
          new Notice(t('settings.profiles.failure'));
        }
        return;
      }
      this.close();
      this.onSaved?.();
    };
    const { saveButton } = this.addFooter(() => { void submit(); });
    saveButton.disabled = model.disabled;
    input.focus();
  }

  /** Grows with its text. */
  #text(parent: HTMLElement, label: string, value: string | undefined, cls: string): HTMLTextAreaElement {
    const field = parent.createEl('textarea', {
      cls: `claudian-plain-field ${cls}`, attr: { rows: '1', 'aria-label': label, placeholder: label },
    });
    field.value = value ?? '';
    return field;
  }

  #picker(parent: HTMLElement, label: string) {
    const el = parent.createDiv({ cls: 'claudian-profile-picker' });
    const icon = el.createSpan({ cls: 'claudian-profile-picker-icon', attr: { 'aria-hidden': 'true' } });
    return { el, icon, select: el.createEl('select', { attr: { 'aria-label': label } }) };
  }

  #choice(parent: HTMLElement, label: string) {
    const picker = this.#picker(parent, label);
    const { el, select } = picker;
    return {
      ...picker,
      update(options: readonly { value: string; label: string; ariaLabel?: string }[], value?: string | null) {
        select.empty();
        for (const option of options) {
          select.createEl('option', { value: option.value, text: option.ariaLabel ?? option.label });
        }
        // Preserve a fixed provider value even when there is no control to show.
        if (!options.length && value) select.createEl('option', { value, text: value });
        select.value = value ?? '';
        el.toggleClass('claudian-hidden', !options.length);
      },
      value: () => select.value,
    };
  }
}

/** Rising bars, filled up to the chosen level. */
function drawLevel(parent: HTMLElement, level: number, count: number): void {
  parent.empty();
  const svg = parent.createSvg('svg', { attr: { viewBox: '0 0 24 24', fill: 'currentColor' } });
  const step = 20 / count;
  for (let index = 0; index < count; index++) {
    const height = 5 + 13 * (index + 1) / count;
    svg.createSvg('rect', { attr: {
      x: 2 + index * step, y: 20 - height, width: step * 0.7, height, rx: 1, opacity: index <= level ? 1 : 0.25,
    } });
  }
}
