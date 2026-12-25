import { type Keymap, Scope } from 'obsidian';

import { drawPostageStamp } from '@/features/chat/scheduled/postageStamp';
import { atMinutes, formatDate, formatSendTime, formatTime, localDay, minutesOf } from '@/features/chat/scheduled/scheduleDates';
import { t } from '@/i18n/i18n';

const DAYS_SHOWN = 7;
const SLIDER_STEP_MINUTES = 15;

const pad = (value: number) => String(value).padStart(2, '0');
const toDateInput = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const toTimeInput = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

interface OpenPopover {
  readonly el: HTMLElement;
  readonly days: readonly { readonly date: Date; readonly button: HTMLButtonElement }[];
  readonly slider: HTMLInputElement;
  readonly time: HTMLInputElement;
  readonly date: HTMLInputElement;
  /** Regains focus when the popover closes from inside. */
  readonly trigger: HTMLElement;
  removeOutsideListener(): void;
}

/** The send time as a letter shows it: written on its line and on its stamp. Either opens a small popover to change it. */
export class SendTimePicker {
  private open: OpenPopover | null = null;
  private readonly scope = new Scope();
  private readonly textButton: HTMLButtonElement;
  private readonly stampButton: HTMLButtonElement;

  constructor(private readonly options: {
    readonly keymap: Keymap;
    /** The letter's row for the written time, labelled by `labelEl`. */
    readonly rowEl: HTMLElement;
    readonly labelEl: HTMLElement;
    /** Holds the stamp, and the popover under it. */
    readonly stampHostEl: HTMLElement;
    value: Date;
    /** Days that already have prompts are marked. */
    readonly busyDays: ReadonlySet<number>;
    onChange(): void;
  }) {
    const { rowEl, labelEl, stampHostEl } = options;
    this.textButton = rowEl.createEl('button', {
      cls: 'claudian-letter-field',
      attr: { type: 'button', id: `${labelEl.id}-value`, 'aria-labelledby': `${labelEl.id} ${labelEl.id}-value` },
    });
    this.stampButton = stampHostEl.createEl('button', {
      cls: 'claudian-letter-stamp', attr: { type: 'button', 'aria-label': t('chat.scheduled.changeTime') },
    });
    for (const trigger of [this.textButton, this.stampButton]) {
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.addEventListener('click', () => (this.open ? this.close(true) : this.show(trigger)));
    }
    this.scope.register([], 'Escape', () => {
      this.close(true);
      return false;
    });
    this.present(false);
  }

  get value(): Date {
    return this.options.value;
  }

  /** Marks the written time as the field an error is about. */
  setError(errorId: string | null): void {
    if (errorId) this.textButton.setAttribute('aria-describedby', errorId);
    else this.textButton.removeAttribute('aria-describedby');
  }

  close(restoreFocus: boolean): void {
    const { open } = this;
    if (!open) return;
    this.open = null;
    this.options.keymap.popScope(this.scope);
    open.removeOutsideListener();
    open.el.remove();
    this.textButton.setAttribute('aria-expanded', 'false');
    this.stampButton.setAttribute('aria-expanded', 'false');
    if (restoreFocus) open.trigger.focus();
  }

  private show(trigger: HTMLElement): void {
    const { labelEl, stampHostEl, busyDays, keymap } = this.options;
    const nameId = `${labelEl.id}-popover`;
    const el = stampHostEl.createDiv({ cls: 'claudian-letter-popover', attr: { role: 'dialog', 'aria-labelledby': nameId } });
    // Hidden, since Obsidian would show an `aria-label` as a tooltip over the popover.
    el.createSpan({ cls: 'claudian-hidden', text: t('chat.scheduled.sendTime'), attr: { id: nameId } });
    const strip = el.createDiv({ cls: 'claudian-letter-days' });
    const today = new Date();
    const days = Array.from({ length: DAYS_SHOWN }, (_, offset) => {
      const date = localDay(today, offset);
      const isBusy = busyDays.has(date.getTime());
      const full = formatDate(date, { weekday: 'long', month: 'long', day: 'numeric' });
      const button = strip.createEl('button', {
        cls: isBusy ? 'claudian-letter-day claudian-letter-day--busy' : 'claudian-letter-day',
        attr: { type: 'button', 'aria-label': isBusy ? t('chat.scheduled.busyDay', { day: full }) : full },
      });
      button.createSpan({ text: formatDate(date, { weekday: 'short' }) });
      button.createSpan({ cls: 'claudian-letter-day-number', text: String(date.getDate()) });
      button.addEventListener('click', () => this.change(atMinutes(date, minutesOf(this.value))));
      return { date, button };
    });

    const timeRow = el.createDiv({ cls: 'claudian-letter-popover-row' });
    const slider = timeRow.createEl('input', {
      attr: {
        type: 'range', min: '0', max: String(24 * 60 - SLIDER_STEP_MINUTES), step: String(SLIDER_STEP_MINUTES),
        'aria-label': t('chat.scheduled.timeOfDay'),
      },
    });
    slider.addEventListener('input', () => this.change(atMinutes(this.value, slider.valueAsNumber), 'dragging'));
    slider.addEventListener('change', () => this.change(atMinutes(this.value, slider.valueAsNumber)));
    const time = timeRow.createEl('input', { attr: { type: 'time', 'aria-label': t('chat.scheduled.time') } });
    time.addEventListener('change', () => {
      const [hours, minutes] = time.value.split(':').map(Number);
      if (Number.isInteger(minutes)) this.change(atMinutes(this.value, hours * 60 + minutes));
    });

    const dateRow = el.createDiv({ cls: 'claudian-letter-popover-row claudian-letter-popover-row--date' });
    const dateLabel = dateRow.createEl('label', { text: t('chat.scheduled.date') });
    const date = dateRow.createEl('input', { attr: { type: 'date', min: toDateInput(today), id: `${this.textButton.id}-date` } });
    dateLabel.htmlFor = date.id;
    date.addEventListener('change', () => {
      const [year, month, day] = date.value.split('-').map(Number);
      if (day) this.change(atMinutes(new Date(year, month - 1, day), minutesOf(this.value)));
    });

    const doc = stampHostEl.ownerDocument;
    const isInside = (node: Node | null) =>
      !!node && (el.contains(node) || this.textButton.contains(node) || this.stampButton.contains(node));
    const onPointerDown = (event: PointerEvent) => {
      if (!isInside(event.target as Node | null)) this.close(false);
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    el.addEventListener('focusout', (event) => {
      const next = event.relatedTarget as Node | null;
      if (next && !isInside(next)) this.close(false);
    });
    this.open = {
      el, days, slider, time, date, trigger,
      removeOutsideListener: () => doc.removeEventListener('pointerdown', onPointerDown, true),
    };
    keymap.pushScope(this.scope);
    trigger.setAttribute('aria-expanded', 'true');
    this.presentPopover();
    (days.find(day => day.button.getAttribute('aria-pressed') === 'true')?.button ?? date).focus();
  }

  private change(value: Date, phase: 'dragging' | 'settled' = 'settled'): void {
    this.options.value = value;
    this.present(phase === 'settled');
    this.options.onChange();
  }

  /** Only a settled choice stamps the letter; the slider redraws many times a second. */
  private present(stamped: boolean): void {
    this.textButton.setText(formatSendTime(this.value));
    drawPostageStamp(this.stampButton, this.value);
    this.stampButton.toggleClass('claudian-letter-stamp--stamped', stamped);
    this.presentPopover();
  }

  private presentPopover(): void {
    const { open, value } = this;
    if (!open) return;
    const day = localDay(value).getTime();
    for (const { date, button } of open.days) button.setAttribute('aria-pressed', String(date.getTime() === day));
    open.slider.value = String(minutesOf(value));
    open.slider.setAttribute('aria-valuetext', formatTime(value));
    open.time.value = toTimeInput(value);
    open.date.value = toDateInput(value);
  }
}
