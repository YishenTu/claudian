import { type App, Notice, Setting } from 'obsidian';

import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';

import type {
  PiConfirmationResult,
  PiDialogResult,
  PiExtensionUIConfirmRequest,
  PiExtensionUIEditorRequest,
  PiExtensionUIInputRequest,
  PiExtensionUINotifyRequest,
  PiExtensionUIRenderer,
  PiExtensionUISelectRequest,
  PiValueResult,
} from '../runtime/PiExtensionUIBridge';

export class ObsidianPiExtensionUIRenderer implements PiExtensionUIRenderer {
  constructor(private readonly app: App) {}

  async select(
    request: PiExtensionUISelectRequest,
    signal: AbortSignal,
  ): Promise<PiValueResult> {
    return new PiSelectModal(this.app, request, signal).openAndWait();
  }

  async confirm(
    request: PiExtensionUIConfirmRequest,
    signal: AbortSignal,
  ): Promise<PiConfirmationResult> {
    return new PiConfirmModal(this.app, request, signal).openAndWait();
  }

  async input(
    request: PiExtensionUIInputRequest,
    signal: AbortSignal,
  ): Promise<PiValueResult> {
    return new PiTextModal(this.app, request, signal, false).openAndWait();
  }

  async editor(
    request: PiExtensionUIEditorRequest,
    signal: AbortSignal,
  ): Promise<PiValueResult> {
    return new PiTextModal(this.app, request, signal, true).openAndWait();
  }

  notify(request: PiExtensionUINotifyRequest): void {
    new Notice(getDisplayText(request));
  }
}

function getDisplayText(request: Record<string, unknown>): string {
  const message = typeof request.message === 'string' ? request.message.trim() : '';
  const title = typeof request.title === 'string' ? request.title.trim() : '';
  return message || title || t('chat.pi.notification');
}

function getTitle(request: Record<string, unknown>, fallback: string): string {
  return typeof request.title === 'string' && request.title.trim()
    ? request.title.trim()
    : fallback;
}

function getMessage(request: Record<string, unknown>): string {
  return typeof request.message === 'string' ? request.message.trim() : '';
}

interface PiSelectOption {
  label: string;
  value: string;
}

function getSelectOptions(request: Record<string, unknown>): PiSelectOption[] {
  const rawOptions = Array.isArray(request.options) ? request.options : [];
  return rawOptions.flatMap((option): PiSelectOption[] => {
    if (typeof option === 'string' && option.trim()) {
      return [{ label: option.trim(), value: option }];
    }
    if (!option || typeof option !== 'object' || Array.isArray(option)) {
      return [];
    }

    const record = option as Record<string, unknown>;
    const value = typeof record.value === 'string' ? record.value.trim() : '';
    const label = typeof record.label === 'string' && record.label.trim()
      ? record.label.trim()
      : value;
    return value ? [{ label, value }] : [];
  });
}

abstract class PiExtensionModal<TAnswer> extends AccessibleModal {
  private resolve!: (result: PiDialogResult<TAnswer>) => void;
  private readonly resultPromise = new Promise<PiDialogResult<TAnswer>>((resolve) => {
    this.resolve = resolve;
  });

  constructor(
    app: App,
    protected readonly request: Record<string, unknown>,
    private readonly signal: AbortSignal,
  ) {
    super(app);
  }

  openAndWait(): Promise<PiDialogResult<TAnswer>> {
    if (this.signal.aborted) {
      return Promise.resolve({ cancelled: true });
    }

    const abortHandler = (): void => {
      this.finish({ cancelled: true });
      this.close();
    };
    this.signal.addEventListener('abort', abortHandler, { once: true });
    void this.resultPromise.finally(() => {
      this.signal.removeEventListener('abort', abortHandler);
    });
    this.open();
    return this.resultPromise;
  }

  override onOpen(): void {
    this.contentEl.empty();
    this.contentEl.addClass('claudian-pi-extension-modal');
    this.render();
  }

  override onClose(): void {
    this.finish({ cancelled: true });
  }

  protected abstract render(): void;

  protected finish(result: PiDialogResult<TAnswer>): void {
    // Closing also resolves cancellation. The first resolution of the promise wins.
    this.resolve(result);
  }

  protected renderHeader(fallbackTitle: string): void {
    this.setTitle(getTitle(this.request, fallbackTitle));
    const message = getMessage(this.request);
    if (message) {
      this.contentEl.createEl('p', { cls: 'claudian-pi-extension-message', text: message });
    }
  }

  /** Cancel, then the primary action when the dialog has one. */
  protected renderActions(cancelled: PiDialogResult<TAnswer>, primary?: { text: string; run: () => void }): void {
    const actions = new Setting(this.contentEl).addButton(button => button
      .setButtonText(t('common.cancel'))
      .onClick(() => this.answer(cancelled)));
    if (primary) actions.addButton(button => button.setButtonText(primary.text).setCta().onClick(primary.run));
  }

  protected answer(result: PiDialogResult<TAnswer>): void {
    this.finish(result);
    this.close();
  }
}

class PiSelectModal extends PiExtensionModal<{ value: string }> {
  protected render(): void {
    this.renderHeader(t('chat.pi.extension'));
    const listEl = this.contentEl.createDiv({ cls: 'claudian-choice-list' });
    for (const option of getSelectOptions(this.request)) {
      const button = listEl.createEl('button', {
        cls: 'claudian-choice-option', text: option.label, attr: { type: 'button' },
      });
      button.addEventListener('click', () => this.answer({ value: option.value }));
    }
    this.renderActions({ cancelled: true });
  }
}

class PiConfirmModal extends PiExtensionModal<{ confirmed: boolean }> {
  protected render(): void {
    this.renderHeader(t('chat.pi.extension'));
    this.renderActions({ confirmed: false }, {
      text: t('common.confirm'),
      run: () => this.answer({ confirmed: true }),
    });
  }
}

class PiTextModal extends PiExtensionModal<{ value: string }> {
  constructor(
    app: App,
    request: Record<string, unknown>,
    signal: AbortSignal,
    private readonly multiline: boolean,
  ) {
    super(app, request, signal);
  }

  protected render(): void {
    this.renderHeader(t('chat.pi.extension'));
    const input = this.multiline
      ? this.contentEl.createEl('textarea', { attr: { rows: 8 } })
      : this.contentEl.createEl('input', { type: 'text' });
    input.setAttribute('aria-label', getTitle(this.request, t('chat.pi.extension')));
    if (typeof this.request.placeholder === 'string') input.placeholder = this.request.placeholder;
    input.value = [this.multiline ? this.request.prefill : undefined, this.request.value, this.request.defaultValue]
      .find(value => typeof value === 'string') ?? '';

    const submit = (): void => this.answer({ value: input.value });
    if (!this.multiline) {
      (input as HTMLInputElement).addEventListener('keydown', (event) => {
        // Enter that commits an input-method candidate is not a submission.
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        submit();
      });
    }
    this.renderActions({ cancelled: true }, { text: t('chat.questions.submit'), run: submit });
    window.setTimeout(() => input.focus(), 0);
  }
}
