import { type Keymap, Scope, setIcon } from 'obsidian';

import { dayOf, nextRun, type RepeatRule, timeOfDay, type Weekday, WEEKDAYS } from '@/core/messaging/RepeatRule';
import { drawPostageStamp } from '@/features/chat/scheduled/postageStamp';
import {
  atMinutes,
  formatDate,
  formatRepeat,
  formatSendTime,
  formatTime,
  localDay,
  minutesOf,
} from '@/features/chat/scheduled/scheduleDates';
import { formatWeekday, WEEK } from '@/features/chat/utils/repeatDays';
import { t } from '@/i18n/i18n';

const DAYS_SHOWN = 7;
const SLIDER_STEP_MINUTES = 15;

/** Once, or at the same time on some weekdays. */
type SendTime =
  | { readonly mode: 'once'; readonly at: Date }
  | { readonly mode: 'repeat'; readonly rule: RepeatRule };

/** The part of the popover that differs between the modes. */
interface ModeControls {
  readonly mode: SendTime['mode'];
  readonly days: readonly { readonly button: HTMLButtonElement; isChosen(): boolean }[];
  /** Shows the date to change it, or the next run. */
  presentDate(): void;
}

interface OpenPopover {
  readonly el: HTMLElement;
  readonly modes: readonly { readonly mode: SendTime['mode']; readonly button: HTMLButtonElement }[];
  readonly stripEl: HTMLElement;
  readonly slider: HTMLInputElement;
  readonly time: HTMLInputElement;
  readonly dateRowEl: HTMLElement;
  controls: ModeControls | null;
  /** Regains focus when the popover closes from inside. */
  readonly trigger: HTMLElement;
  removeOutsideListener(): void;
}

/** The send time as a letter shows it: written on its line and on its stamp. Either opens a small popover to change it. */
export class SendTimePicker {
  private open: OpenPopover | null = null;
  private sendTime: SendTime;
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
    readonly at: Date;
    readonly repeat?: RepeatRule;
    /** Days that already have prompts are marked. */
    readonly busyDays: ReadonlySet<number>;
    onChange(): void;
  }) {
    const { rowEl, labelEl, stampHostEl, at, repeat } = options;
    this.sendTime = repeat ? { mode: 'repeat', rule: repeat } : { mode: 'once', at };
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

  /** The send time, or the next run of a repeating task. */
  get at(): Date {
    return this.sendTime.mode === 'once' ? this.sendTime.at : nextRun(this.sendTime.rule);
  }

  get repeat(): RepeatRule | undefined {
    return this.sendTime.mode === 'repeat' ? this.sendTime.rule : undefined;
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
    const { labelEl, stampHostEl, keymap } = this.options;
    const nameId = `${labelEl.id}-popover`;
    const el = stampHostEl.createDiv({ cls: 'claudian-letter-popover', attr: { role: 'dialog', 'aria-labelledby': nameId } });
    // Hidden, since Obsidian would show an `aria-label` as a tooltip over the popover.
    el.createSpan({ cls: 'claudian-hidden', text: t('chat.scheduled.sendTime'), attr: { id: nameId } });
    const modesEl = el.createDiv({ cls: 'claudian-letter-modes' });
    const modes = (['once', 'repeat'] as const).map((mode) => {
      const button = modesEl.createEl('button', { cls: 'claudian-letter-mode', attr: { type: 'button' } });
      if (mode === 'repeat') setIcon(button.createSpan({ attr: { 'aria-hidden': 'true' } }), 'repeat');
      button.createSpan({ text: t(`chat.scheduled.${mode}`) });
      button.addEventListener('click', () => this.switchMode(mode));
      return { mode, button };
    });
    const stripEl = el.createDiv({ cls: 'claudian-letter-days' });

    const timeRow = el.createDiv({ cls: 'claudian-letter-popover-row' });
    const slider = timeRow.createEl('input', {
      attr: {
        type: 'range', min: '0', max: String(24 * 60 - SLIDER_STEP_MINUTES), step: String(SLIDER_STEP_MINUTES),
        'aria-label': t('chat.scheduled.timeOfDay'),
      },
    });
    slider.addEventListener('input', () => this.changeMinutes(slider.valueAsNumber, 'dragging'));
    slider.addEventListener('change', () => this.changeMinutes(slider.valueAsNumber));
    const time = timeRow.createEl('input', { attr: { type: 'time', 'aria-label': t('chat.scheduled.time') } });
    time.addEventListener('change', () => {
      const [hours, minutes] = time.value.split(':').map(Number);
      if (Number.isInteger(minutes)) this.changeMinutes(hours * 60 + minutes);
    });

    const dateRowEl = el.createDiv({ cls: 'claudian-letter-popover-row claudian-letter-popover-row--date' });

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
      el, modes, stripEl, slider, time, dateRowEl, trigger, controls: null,
      removeOutsideListener: () => doc.removeEventListener('pointerdown', onPointerDown, true),
    };
    keymap.pushScope(this.scope);
    trigger.setAttribute('aria-expanded', 'true');
    this.presentPopover();
    const chosen = this.open.controls?.days.find(day => day.isChosen())?.button;
    (chosen ?? time).focus();
  }

  /** Repeating starts on the day that was chosen; going back takes the next run's day. */
  private switchMode(mode: SendTime['mode']): void {
    const { at, sendTime } = this;
    if (mode === sendTime.mode) return;
    if (mode === 'once') return this.change({ mode, at });
    const rule = { days: [WEEKDAYS[at.getDay()]], time: timeOfDay(at) };
    // Within a week the weekday says it all, and a first day would hold back days added before it.
    this.change({ mode, rule: dayOf(nextRun(rule)) < dayOf(at) ? { ...rule, from: dayOf(at) } : rule });
  }

  private changeMinutes(minutes: number, phase?: 'dragging'): void {
    const at = atMinutes(this.at, minutes);
    this.change(this.sendTime.mode === 'once' ? { mode: 'once', at }
      : { mode: 'repeat', rule: { ...this.sendTime.rule, time: timeOfDay(at) } }, phase);
  }

  private toggleDay(day: Weekday): void {
    if (this.sendTime.mode !== 'repeat') return;
    const { rule } = this.sendTime;
    const days = WEEK.filter(item => (item === day) !== rule.days.includes(item));
    // The last day stays chosen, since a task without one would never run.
    if (days.length) this.change({ mode: 'repeat', rule: { ...rule, days } });
  }

  private change(sendTime: SendTime, phase: 'dragging' | 'settled' = 'settled'): void {
    this.sendTime = sendTime;
    this.present(phase === 'settled');
    this.options.onChange();
  }

  /** Only a settled choice stamps the letter; the slider redraws many times a second. */
  private present(stamped: boolean): void {
    const { at, repeat } = this;
    this.textButton.empty();
    if (repeat) setIcon(this.textButton.createSpan({ cls: 'claudian-letter-repeat', attr: { 'aria-hidden': 'true' } }), 'repeat');
    this.textButton.createSpan({ text: repeat ? formatRepeat(repeat) : formatSendTime(at) });
    drawPostageStamp(this.stampButton, at, repeat !== undefined);
    this.stampButton.toggleClass('claudian-letter-stamp--stamped', stamped);
    this.presentPopover();
  }

  private presentPopover(): void {
    const { open, at } = this;
    if (!open) return;
    const { mode } = this.sendTime;
    if (open.controls?.mode !== mode) {
      open.stripEl.empty();
      open.dateRowEl.empty();
      open.controls = mode === 'once' ? this.buildDates(open) : this.buildWeekdays(open);
    }
    for (const item of open.modes) item.button.setAttribute('aria-pressed', String(item.mode === mode));
    for (const day of open.controls.days) day.button.setAttribute('aria-pressed', String(day.isChosen()));
    open.controls.presentDate();
    open.slider.value = String(minutesOf(at));
    open.slider.setAttribute('aria-valuetext', formatTime(at));
    open.time.value = timeOfDay(at);
  }

  private buildDates({ stripEl, dateRowEl }: OpenPopover): ModeControls {
    const { busyDays } = this.options;
    const today = new Date();
    const changeDay = (day: Date) => this.change({ mode: 'once', at: atMinutes(day, minutesOf(this.at)) });
    const days = Array.from({ length: DAYS_SHOWN }, (_, offset) => {
      const date = localDay(today, offset);
      const isBusy = busyDays.has(date.getTime());
      const full = formatDate(date, { weekday: 'long', month: 'long', day: 'numeric' });
      const button = stripEl.createEl('button', {
        cls: isBusy ? 'claudian-letter-day claudian-letter-day--busy' : 'claudian-letter-day',
        attr: { type: 'button', 'aria-label': isBusy ? t('chat.scheduled.busyDay', { day: full }) : full },
      });
      button.createSpan({ text: formatDate(date, { weekday: 'short' }) });
      button.createSpan({ cls: 'claudian-letter-day-number', text: String(date.getDate()) });
      button.addEventListener('click', () => changeDay(date));
      return { button, isChosen: () => date.getTime() === localDay(this.at).getTime() };
    });
    const label = dateRowEl.createEl('label', { text: t('chat.scheduled.date') });
    const input = dateRowEl.createEl('input', { attr: { type: 'date', min: dayOf(today), id: `${this.textButton.id}-date` } });
    label.htmlFor = input.id;
    input.addEventListener('change', () => {
      const [year, month, day] = input.value.split('-').map(Number);
      if (day) changeDay(new Date(year, month - 1, day));
    });
    return { mode: 'once', days, presentDate: () => { input.value = dayOf(this.at); } };
  }

  private buildWeekdays({ stripEl, dateRowEl }: OpenPopover): ModeControls {
    const days = WEEK.map((day) => {
      const button = stripEl.createEl('button', {
        cls: 'claudian-letter-day claudian-letter-day--weekly', text: formatWeekday(day, 'short'),
        attr: { type: 'button', 'aria-label': formatWeekday(day, 'long') },
      });
      button.addEventListener('click', () => this.toggleDay(day));
      return { button, isChosen: () => !!this.repeat?.days.includes(day) };
    });
    dateRowEl.createSpan({ text: t('chat.scheduled.next') });
    const nextEl = dateRowEl.createSpan({ cls: 'claudian-letter-next' });
    return {
      mode: 'repeat', days,
      presentDate: () => nextEl.setText(formatDate(this.at, { weekday: 'long', month: 'short', day: 'numeric' })),
    };
  }
}
