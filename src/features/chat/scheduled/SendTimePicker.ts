import { type Keymap, Scope, setIcon } from 'obsidian';

import { type DailyRule, dayOf, type IntervalRule, isRepeatMinutes, MAX_REPEAT_MINUTES, nextRun, type RepeatRule, timeOfDay, type Weekday, WEEKDAYS } from '@/core/messaging/RepeatRule';
import { drawTaskStamp } from '@/features/chat/scheduled/postageStamp';
import {
  atMinutes,
  formatDate,
  formatRepeat,
  formatSendTime,
  formatTime,
  localDay,
  minutesOf,
} from '@/features/chat/scheduled/scheduleDates';
import { formatWeekday, splitInterval, WEEK } from '@/features/chat/utils/repeatText';
import { countForm, t } from '@/i18n/i18n';

const DAYS_SHOWN = 7;
const SLIDER_STEP_MINUTES = 15;
/** What the buttons beside an interval change it by. */
const INTERVAL_STEP = { hours: 1, minutes: 5 } as const;
const SLIDER_MAX = 24 * 60 - SLIDER_STEP_MINUTES;

interface IntervalTime { readonly mode: 'interval'; readonly rule: IntervalRule }
interface DailyTime { readonly mode: 'daily'; readonly rule: DailyRule }
type SendTime = { readonly mode: 'once' | 'now'; readonly at: Date } | IntervalTime | DailyTime;
type Mode = SendTime['mode'];
/** The part of the popover that differs between the modes. It exists only while its mode is the chosen one. */
interface ModeControls {
  readonly mode: Mode;
  readonly days: readonly { readonly button: HTMLButtonElement; isChosen(): boolean }[];
  setTimeOfDay(minutes: number): void;
  present(): void;
}

/** Where a mode puts its controls: above the time of day, and after it. */
interface ModeHosts {
  readonly stripEl: HTMLElement;
  readonly calendarEl: HTMLElement;
}

interface OpenPopover extends ModeHosts {
  readonly el: HTMLElement;
  readonly modes: readonly { readonly mode: Mode; readonly button: HTMLButtonElement }[];
  readonly slider: HTMLInputElement;
  readonly time: HTMLInputElement;
  controls: ModeControls;
  /** Regains focus when the popover closes from inside. */
  readonly trigger: HTMLElement;
  removeOutsideListener(): void;
}

/**
 * The send time as a letter shows it: written on its line and on its stamp. Either opens a small popover to change it,
 * where every choice applies at once.
 */
export class SendTimePicker {
  private open: OpenPopover | null = null;
  private sendTime: SendTime;
  private readonly scope = new Scope();
  private readonly textButton: HTMLButtonElement;
  private readonly stampButton: HTMLButtonElement;

  constructor(private readonly options: {
    readonly keymap: Keymap;
    /** The letter's row for the written time, labelled by `labelEl`. The popover opens over or under it. */
    readonly rowEl: HTMLElement;
    readonly labelEl: HTMLElement;
    readonly stampHostEl: HTMLElement;
    readonly at: Date;
    readonly repeat?: RepeatRule;
    readonly immediate: boolean;
    /** A saved letter is sent at once by its own button. */
    readonly editing: boolean;
    readonly allowRepeat: boolean;
    /** Days that already have prompts are marked. */
    readonly busyDays: ReadonlySet<number>;
    onChange(): void;
  }) {
    const { rowEl, labelEl, stampHostEl, at, repeat } = options;
    if (!repeat) this.sendTime = { mode: options.immediate ? 'now' : 'once', at };
    else this.sendTime = 'days' in repeat ? { mode: 'daily', rule: repeat } : { mode: 'interval', rule: repeat };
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
    this.present();
  }

  get immediate() { return this.sendTime.mode === 'now'; }

  /** The send time, or the next run of a repeating task. */
  get at(): Date {
    return 'at' in this.sendTime ? this.sendTime.at : nextRun(this.sendTime.rule);
  }

  get repeat(): RepeatRule | undefined {
    return 'at' in this.sendTime ? undefined : this.sendTime.rule;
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
    const { labelEl, rowEl, keymap } = this.options;
    const nameId = `${labelEl.id}-popover`;
    const el = rowEl.createDiv({ cls: 'claudian-letter-popover', attr: { role: 'dialog', 'aria-labelledby': nameId } });
    this.textButton.after(el);
    // Lines up with the written time where the letter has room for it.
    el.style.setProperty('--claudian-letter-time-start', `${this.textButton.offsetLeft}px`);
    // Hidden, since Obsidian would show an `aria-label` as a tooltip over the popover.
    el.createSpan({ cls: 'claudian-hidden', text: t('chat.scheduled.sendTime'), attr: { id: nameId } });
    const modesEl = el.createDiv({ cls: 'claudian-letter-modes' });
    const { editing, allowRepeat } = this.options;
    const choices: Mode[] = ['once'];
    if (!editing) choices.unshift('now');
    if (allowRepeat) choices.push('interval', 'daily');
    const modes = choices.map((mode) => {
      const button = modesEl.createEl('button', { cls: 'claudian-letter-mode', attr: { type: 'button' } });
      button.setText(t(`chat.scheduled.${mode}`));
      button.addEventListener('click', () => this.switchMode(mode));
      return { mode, button };
    });
    const stripEl = el.createDiv({ cls: 'claudian-letter-days' });

    const timeRow = el.createDiv({ cls: 'claudian-letter-popover-row' });
    const slider = timeRow.createEl('input', {
      attr: {
        type: 'range', min: '0', max: String(SLIDER_MAX), step: String(SLIDER_STEP_MINUTES),
        'aria-label': t('chat.scheduled.timeOfDay'),
      },
    });
    slider.addEventListener('input', () => this.open?.controls.setTimeOfDay(slider.valueAsNumber));
    const time = timeRow.createEl('input', { attr: { type: 'time', 'aria-label': t('chat.scheduled.time') } });
    time.addEventListener('change', () => {
      const [hours, minutes] = time.value.split(':').map(Number);
      if (Number.isInteger(minutes)) this.open?.controls.setTimeOfDay(hours * 60 + minutes);
    });

    const calendarEl = timeRow.createSpan({ cls: 'claudian-letter-calendar' });

    const doc = rowEl.ownerDocument;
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
      el, modes, stripEl, slider, time, calendarEl, trigger, controls: this.buildControls({ stripEl, calendarEl }),
      removeOutsideListener: () => doc.removeEventListener('pointerdown', onPointerDown, true),
    };
    keymap.pushScope(this.scope);
    trigger.setAttribute('aria-expanded', 'true');
    this.presentPopover();
    const chosen = this.open.controls.days.find(day => day.isChosen())?.button;
    if (this.immediate) modes[0].button.focus();
    else (chosen ?? time).focus();
  }

  /** Repeating starts at the time that was chosen; going back takes the next run. */
  private switchMode(mode: Mode): void {
    const { at } = this;
    if (mode === this.sendTime.mode) return;
    if (mode === 'once' || mode === 'now') this.change({ mode, at });
    else if (mode === 'interval') this.repeatEvery(60, at);
    else this.change({ mode, rule: { days: WEEKDAYS, time: timeOfDay(at), from: dayOf(at) } });
  }

  private repeatEvery(everyMinutes: number, start: Date): void {
    this.change({ mode: 'interval', rule: { everyMinutes, start: start.toISOString() } });
  }

  private change(sendTime: SendTime): void {
    this.sendTime = sendTime;
    this.present();
    this.options.onChange();
  }

  private present(): void {
    const { at, repeat } = this;
    this.textButton.empty();
    setIcon(this.textButton.createSpan({ cls: 'claudian-letter-repeat', attr: { 'aria-hidden': 'true' } }), repeat ? 'repeat' : 'clock');
    this.textButton.createSpan({ text: this.immediate ? t('chat.scheduled.now') : repeat ? formatRepeat(repeat) : formatSendTime(at) });
    this.stampButton.empty();
    this.stampButton.toggleClass('claudian-mail-series', !!repeat);
    if (repeat) drawTaskStamp(this.stampButton.createSpan(), at);
    drawTaskStamp(this.stampButton.createSpan(), this.immediate ? new Date() : at);
    if (repeat) drawTaskStamp(this.stampButton.createSpan(), at);
    this.presentPopover();
  }

  private presentPopover(): void {
    const { open, at, sendTime: { mode } } = this;
    if (!open) return;
    open.el.toggleClass('claudian-mail-immediate', this.immediate);
    if (open.controls.mode !== mode) {
      open.stripEl.empty();
      open.calendarEl.empty();
      open.controls = this.buildControls(open);
    }
    for (const item of open.modes) item.button.setAttribute('aria-pressed', String(item.mode === mode));
    for (const day of open.controls.days) day.button.setAttribute('aria-pressed', String(day.isChosen()));
    open.controls.present();
    open.slider.value = String(minutesOf(at));
    open.slider.style.setProperty('--claudian-slider-fill', `${100 * Math.min(1, minutesOf(at) / SLIDER_MAX)}%`);
    open.slider.setAttribute('aria-valuetext', formatTime(at));
    open.time.value = timeOfDay(at);
  }

  private buildControls(hosts: ModeHosts): ModeControls {
    switch (this.sendTime.mode) {
      case 'now': return { mode: 'now', days: [], setTimeOfDay() {}, present() {} };
      case 'once': return this.buildDates(hosts);
      case 'interval': return this.buildInterval(hosts);
      case 'daily': return this.buildWeekdays(hosts);
    }
  }

  private buildDates({ stripEl, calendarEl }: ModeHosts): ModeControls {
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
    // Days past the strip come from the browser's own calendar, which needs an input to open from.
    const calendar = calendarEl.createEl('button', { attr: { type: 'button', 'aria-label': t('chat.scheduled.date') } });
    setIcon(calendar, 'calendar');
    const input = calendarEl.createEl('input', { attr: { type: 'date', min: dayOf(today), tabindex: '-1', 'aria-hidden': 'true' } });
    calendar.addEventListener('click', () => input.showPicker());
    input.addEventListener('change', () => {
      const [year, month, day] = input.value.split('-').map(Number);
      if (day) changeDay(new Date(year, month - 1, day));
    });
    return {
      mode: 'once', days,
      setTimeOfDay: (minutes) => this.change({ mode: 'once', at: atMinutes(this.at, minutes) }),
      present: () => {
        input.value = dayOf(this.at);
        calendar.setAttribute('aria-pressed', String(!days.some(day => day.isChosen())));
      },
    };
  }

  private buildInterval({ stripEl }: ModeHosts): ModeControls {
    const everyMinutes = () => (this.sendTime as IntervalTime).rule.everyMinutes;
    const read = () => splitInterval(everyMinutes());
    // Kept while the time changes, since one that has passed moves the next run to tomorrow and back.
    const startDay = this.at;
    // The next run stays, and later ones follow it at the new distance.
    const change = (count: number, unit = read().unit) => {
      const minutes = unit === 'hours' ? count * 60 : count;
      if (isRepeatMinutes(minutes)) this.repeatEvery(minutes, this.at);
      else this.presentPopover();
    };
    const row = stripEl.createDiv({ cls: 'claudian-letter-interval' });
    const beforeEl = row.createSpan();
    const createButton = (label: string, onClick: () => void, text = '') => {
      const button = row.createEl('button', { cls: 'claudian-letter-interval-button', text, attr: { type: 'button', 'aria-label': label } });
      button.addEventListener('click', onClick);
      return button;
    };
    /** Goes to the next multiple of the step, or down to one. */
    const step = (direction: 1 | -1) => {
      const { unit, count } = read();
      const size = INTERVAL_STEP[unit];
      change(direction > 0 ? (Math.floor(count / size) + 1) * size : Math.max(1, (Math.ceil(count / size) - 1) * size));
    };
    const shorter = createButton(t('chat.scheduled.shorterInterval'), () => step(-1), '\u2212');
    const input = row.createEl('input', { attr: { type: 'number', min: '1', step: '1', 'aria-label': t('chat.scheduled.timeBetween') } });
    input.addEventListener('change', () => change(input.valueAsNumber));
    const longer = createButton(t('chat.scheduled.longerInterval'), () => step(1), '+');
    const unitButton = createButton('', () => (read().unit === 'hours' ? change(30, 'minutes') : change(1, 'hours')));
    unitButton.addClass('claudian-letter-interval-unit');
    const unitEl = unitButton.createSpan();
    setIcon(unitButton.createSpan({ attr: { 'aria-hidden': 'true' } }), 'chevrons-up-down');
    return {
      mode: 'interval', days: [],
      setTimeOfDay: (minutes) => {
        const now = new Date();
        const start = atMinutes(startDay, minutes);
        this.repeatEvery(everyMinutes(), start > now ? start : atMinutes(localDay(now, 1), minutes));
      },
      present: () => {
        const { unit, count } = read();
        // Without a count, the text keeps its placeholder, which marks where the field goes.
        const [before, after] = t(`chat.scheduled.${unit === 'hours' ? 'everyHours' : 'everyMinutes'}.${countForm(count)}`).split('{count}');
        beforeEl.setText(before.trim());
        unitEl.setText(after.trim());
        unitButton.setAttribute('aria-label', t('chat.scheduled.changeUnit', { unit: after.trim() }));
        input.value = String(count);
        shorter.disabled = count === 1;
        longer.disabled = everyMinutes() === MAX_REPEAT_MINUTES;
      },
    };
  }

  private buildWeekdays({ stripEl }: ModeHosts): ModeControls {
    const rule = () => (this.sendTime as DailyTime).rule;
    const toggleDay = (day: Weekday) => {
      const chosen = WEEK.filter(item => (item === day) !== rule().days.includes(item));
      // The last day stays chosen, since a task without one would never run.
      if (chosen.length) this.change({ mode: 'daily', rule: { ...rule(), days: chosen } });
    };
    const days = WEEK.map((day) => {
      const button = stripEl.createEl('button', {
        cls: 'claudian-letter-day claudian-letter-day--weekly', text: formatWeekday(day, 'short'),
        attr: { type: 'button', 'aria-label': formatWeekday(day, 'long') },
      });
      button.addEventListener('click', () => toggleDay(day));
      return { button, isChosen: () => rule().days.includes(day) };
    });
    return {
      mode: 'daily', days,
      setTimeOfDay: (minutes) =>
        this.change({ mode: 'daily', rule: { ...rule(), time: timeOfDay(atMinutes(this.at, minutes)) } }),
      present() {},
    };
  }
}
