import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

export interface ExcludedTagsInputOptions {
  readonly label: string;
  readonly value: readonly string[];
  /** Receives every edit. Text still being typed counts as a tag, so closing the panel does not lose it. */
  onChange(tags: string[]): void;
  onBlur(): void;
}

const normalizeTag = (text: string): string => text.trim().replace(/^#/, '');

/** A list of tags drawn as paper tags, with a field after them that adds one on Enter or a comma. */
export function addExcludedTagsInput(parent: HTMLElement, options: ExcludedTagsInputOptions): void {
  const tags = [...options.value];
  const el = parent.createDiv({ cls: 'claudian-excluded-tags' });
  const listEl = el.createDiv({ cls: 'claudian-excluded-tags-list' });
  const inputEl = el.createEl('input', {
    cls: 'claudian-excluded-tags-input',
    attr: { type: 'text', spellcheck: 'false', 'aria-label': options.label, placeholder: '#' },
  });

  const publish = (): void => {
    const pending = normalizeTag(inputEl.value);
    options.onChange(pending && !tags.includes(pending) ? [...tags, pending] : [...tags]);
  };
  const remove = (index: number): void => {
    tags.splice(index, 1);
    listEl.children[index].remove();
    publish();
    inputEl.focus();
  };
  const renderTag = (tag: string): void => {
    const tagEl = listEl.createSpan({ cls: 'claudian-excluded-tag' });
    tagEl.createSpan({ text: tag });
    const removeEl = tagEl.createEl('button', {
      attr: { type: 'button', 'aria-label': t('settings.modelPicker.removeLabel', { model: tag }) },
    });
    setIcon(removeEl, 'x');
    removeEl.addEventListener('click', () => remove(tags.indexOf(tag)));
  };
  // Adds only new elements: this runs on blur, and rebuilding the list would lose a click on another tag's button.
  const add = (texts: readonly string[]): void => {
    for (const tag of texts.map(normalizeTag)) {
      if (!tag || tags.includes(tag)) continue;
      tags.push(tag);
      renderTag(tag);
    }
    inputEl.value = '';
    publish();
  };

  inputEl.addEventListener('input', publish);
  inputEl.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      add([inputEl.value]);
    } else if (event.key === 'Backspace' && !inputEl.value && tags.length) {
      event.preventDefault();
      remove(tags.length - 1);
    }
  });
  inputEl.addEventListener('paste', (event) => {
    const lines = (event.clipboardData?.getData('text/plain') ?? '').split(/\r?\n/);
    if (lines.length < 2) return;
    // A single-line field would join the lines. Typed text the paste does not replace is a tag of its own.
    event.preventDefault();
    const { value, selectionStart, selectionEnd } = inputEl;
    add([value.slice(0, selectionStart ?? value.length) + value.slice(selectionEnd ?? value.length), ...lines]);
  });
  inputEl.addEventListener('blur', () => {
    if (inputEl.value) add([inputEl.value]);
    options.onBlur();
  });
  tags.forEach(renderTag);
}
