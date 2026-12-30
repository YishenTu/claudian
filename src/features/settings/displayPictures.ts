import { setIcon } from 'obsidian';

import { getToolIcon } from '@/core/tools/toolIcons';
import { TOOL_EDIT } from '@/core/tools/toolNames';
import type { ClaudianSettings } from '@/core/types/settings';
import { t } from '@/i18n/i18n';
import { drawRobot, mountDrawing } from '@/shared/art/robot';
import { formatDurationMmSs } from '@/utils/date';

export type DisplayOption = keyof Pick<ClaudianSettings,
  | 'chatViewPlacement' | 'chatFontScale' | 'colorBlindFriendlyColors' | 'enableZenMode' | 'enableDualPane' | 'dualPaneSide'
  | 'narrowChatContextPlacement' | 'restoreTabsOnStartup' | 'showTabTitlesByDefault' | 'autoScrollMode' | 'enableFlavorTexts'
  | 'deferMathRenderingDuringStreaming' | 'enableWidgets' | 'expandFileEditsByDefault' | 'pluginRenderedFenceLanguages'
>;

/** A state an option can be pictured in. The fence languages are only pictured as listed or not. */
export type DisplayValue = string | number | boolean;

const CHART_BARS = 7;
/** The length of the loop every picture plays in; the stylesheet times everything by it. */
const LOOP_SECONDS = 6;
/** How often the waiting time changes in a loop. The stylesheet shows each for a sixth of it. */
const CLOCK_TICKS = 6;
const FONT_SAMPLE = 'Aa';
const FORMULA = { base: 'e', exponent: 'iπ', raw: '$e^{i\\pi}+1=0$' };
const WIDGET_CODE = ['<svg>', '  <rect y="8"/>', '</svg>'];
const FENCE_CODE = ['```vega-lite', '{"mark":"bar"}', '```'];

/**
 * One picture being drawn: a window onto the app, or the robot saying something. An option about something that happens
 * plays it in a loop, timed by the stylesheet. Without motion the picture holds the moment that tells the states apart.
 */
interface Scene {
  readonly el: HTMLElement;
  /** The robot is awake in the state that is in effect, and asleep in the others. */
  readonly awake: boolean;
}

function part(parent: HTMLElement, name: string, ...modifiers: string[]): HTMLElement {
  return parent.createDiv({ cls: [name, ...modifiers].map(cls => `claudian-display-picture-${cls}`) });
}

function lines(parent: HTMLElement, count: number): void {
  for (let line = 0; line < count; line++) part(parent, 'line');
}

function code(parent: HTMLElement, text: string): HTMLElement {
  return parent.createEl('code', { text });
}

/** Makes elements appear one after another, as a reply streams in. */
function stream(...els: HTMLElement[]): void {
  els.forEach((el, index) => el.addClass(`claudian-display-picture-arrives-${index + 1}`));
}

/** Two moments in one place. The kind sets when the first gives way, and which one shows without motion. */
function moments(parent: HTMLElement, kind: 'defers' | 'finishes' | 'restarts' | 'waits'): { before: HTMLElement; after: HTMLElement } {
  const el = part(parent, 'moments', `moments--${kind}`);
  return { before: part(el, 'before'), after: part(el, 'after') };
}

function robot({ awake }: Scene, parent: HTMLElement): void {
  mountDrawing(part(parent, 'robot'), '-15 -17 30 27', drawRobot(0, 0, awake ? 'open' : 'asleep'), 'claudian-display-picture-robot-drawing');
}

const appWindow = ({ el }: Scene): HTMLElement => part(el, 'window');
const note = (parent: HTMLElement): void => lines(part(parent, 'note'), 10);

/** Claudian's own panel, with the robot at home in it. */
function chat(scene: Scene, parent: HTMLElement, ...modifiers: string[]): void {
  const chatEl = part(parent, 'chat', ...modifiers);
  robot(scene, chatEl);
  part(chatEl, 'composer');
}

function chatTabs(parent: HTMLElement, titles: readonly string[]): { chatEl: HTMLElement; tabEls: HTMLElement[] } {
  const chatEl = part(parent, 'chat', 'chat--fills');
  const tabsEl = part(chatEl, 'tabs');
  return { chatEl, tabEls: titles.map(text => tabsEl.createSpan({ text })) };
}

/** What the robot says, for options that change how a reply looks. */
function speech(scene: Scene): HTMLElement {
  const saysEl = part(scene.el, 'says');
  robot(scene, saysEl);
  return part(saysEl, 'bubble');
}

/** Part of a conversation, without the robot: these pictures use the chat's own styles. */
const transcript = (scene: Scene, ...modifiers: string[]): HTMLElement =>
  part(part(appWindow(scene), 'transcript'), 'track', ...modifiers);

function diff(parent: HTMLElement): void {
  const diffEl = parent.createDiv({ cls: 'claudian-write-edit-diff' });
  for (const [kind, prefix, text] of [['delete', '-', 'status: draft'], ['insert', '+', 'status: done']]) {
    const lineEl = diffEl.createDiv({ cls: `claudian-diff-line claudian-diff-${kind}` });
    lineEl.createSpan({ cls: 'claudian-diff-prefix', text: prefix });
    lineEl.createSpan({ cls: 'claudian-diff-text', text });
  }
}

/** The status of a reply with nothing to show yet, counting the seconds since it began. */
function waiting(parent: HTMLElement, flavor: 'thinking' | 'sippingCoffee' | 'brewingIdeas'): void {
  const el = parent.createDiv({ cls: 'claudian-thinking' });
  el.createSpan({ text: t(`chat.busyIndicator.flavors.${flavor}`) });
  const hintEl = el.createSpan({ cls: ['claudian-thinking-hint', 'claudian-display-picture-clock'] });
  for (let tick = 0; tick < CLOCK_TICKS; tick++) {
    const duration = formatDurationMmSs(Math.floor(tick * LOOP_SECONDS / CLOCK_TICKS));
    hintEl.createSpan({ text: t('chat.busyIndicator.hint', { duration }) }).setCssProps({ '--claudian-picture-tick': String(tick) });
  }
}

function chart(parent: HTMLElement): HTMLElement {
  const chartEl = part(parent, 'chart');
  for (let bar = 0; bar < CHART_BARS; bar++) part(chartEl, 'bar').setCssProps({ '--claudian-picture-bar': String(bar) });
  return chartEl;
}

function formula(parent: HTMLElement): HTMLElement {
  const mathEl = part(parent, 'math');
  mathEl.createEl('i', { text: FORMULA.base }).createEl('sup', { text: FORMULA.exponent });
  mathEl.createSpan({ text: ' + 1 = 0' });
  return mathEl;
}

const PICTURES: Record<DisplayOption, (scene: Scene, value: DisplayValue) => void> = {
  // The chat opens over or beside the note.
  chatViewPlacement: (scene, value) => {
    const windowEl = appWindow(scene);
    if (value === 'left-sidebar') chat(scene, windowEl, 'chat--opens-left');
    note(windowEl);
    if (value === 'right-sidebar') chat(scene, windowEl, 'chat--opens-right');
    if (value === 'main-tab') chat(scene, windowEl, 'chat--covers', 'arrives-2');
  },
  // The size is relative to the note's, so both are shown.
  chatFontScale: (scene, value) => {
    const windowEl = appWindow(scene);
    const noteEl = part(windowEl, 'note');
    part(noteEl, 'text').setText(FONT_SAMPLE);
    lines(noteEl, 4);
    const chatEl = part(windowEl, 'chat');
    const textEl = part(chatEl, 'text');
    textEl.setText(FONT_SAMPLE);
    textEl.setCssProps({ '--claudian-picture-font-scale': String(Number(value) / 100) });
    robot(scene, chatEl);
  },
  // A finished tab, one waiting for the user, and an edit. Each side keeps its own colors, whichever palette is in effect.
  colorBlindFriendlyColors: (scene, value) => {
    scene.el.addClass('claudian-display-picture--vivid');
    const { chatEl, tabEls } = chatTabs(appWindow(scene), ['1', '2']);
    chatEl.addClass(value ? 'claudian-color-blind-friendly' : 'claudian-standard-colors');
    tabEls[0].addClass('claudian-display-picture-tab--finished');
    tabEls[1].addClass('claudian-display-picture-tab--asks');
    diff(chatEl);
  },
  // The sidebar closes, and the chat stays or goes with it.
  enableZenMode: (scene, value) => {
    const windowEl = appWindow(scene);
    note(windowEl);
    chat(scene, windowEl, 'chat--closes');
    if (!value) return;
    const zenEl = part(windowEl, 'zen');
    robot(scene, zenEl);
    part(zenEl, 'composer');
  },
  // The view grows until there is room for the sessions.
  enableDualPane: (scene, value) => {
    const windowEl = appWindow(scene);
    note(windowEl);
    const viewEl = part(windowEl, 'view');
    chat(scene, viewEl, 'chat--fills');
    if (value) lines(part(viewEl, 'sessions', 'sessions--joins'), 4);
  },
  dualPaneSide: (scene, value) => {
    const windowEl = appWindow(scene);
    if (value === 'left') lines(part(windowEl, 'sessions'), 4);
    chat(scene, windowEl, 'chat--fills');
    if (value === 'right') lines(part(windowEl, 'sessions'), 4);
  },
  // One row naming the project and the files, over the messages or under the input box.
  narrowChatContextPlacement: (scene, value) => {
    const chatEl = part(appWindow(scene), 'chat', 'chat--fills');
    const context = (): void => { lines(part(chatEl, 'context'), 2); };
    if (value === 'header') context();
    robot(scene, chatEl);
    part(chatEl, 'composer');
    if (value === 'footer') context();
  },
  // Three tabs, then the app closes and opens again.
  restoreTabsOnStartup: (scene, value) => {
    const { before, after } = moments(appWindow(scene), 'restarts');
    const openTabs = (parent: HTMLElement): void => {
      const { chatEl, tabEls } = chatTabs(parent, ['1', '2', '3']);
      tabEls[0].addClass('claudian-display-picture-tab--current');
      lines(chatEl, 2);
      robot(scene, chatEl);
    };
    openTabs(before);
    if (value) {
      openTabs(after);
      return;
    }
    const { chatEl, tabEls } = chatTabs(after, ['1']);
    tabEls[0].addClass('claudian-display-picture-tab--current');
    robot(scene, chatEl);
    part(chatEl, 'greeting').setText(t('chat.welcome.hey'));
  },
  // A new tab opens beside one that keeps its number.
  showTabTitlesByDefault: (scene, value) => {
    const { chatEl, tabEls } = chatTabs(appWindow(scene), ['1', value ? t('settings.displayPreview.chatTitle') : '2']);
    tabEls[1].addClass('claudian-display-picture-tab--current');
    tabEls[1].addClass('claudian-display-picture-arrives-2');
    robot(scene, chatEl);
  },
  // A reply outgrows the view: it is left behind, followed until its prompt is at the top, or followed to its end.
  autoScrollMode: (scene, value) => {
    const trackEl = transcript(scene, `track--${String(value)}`);
    lines(trackEl, 3);
    part(trackEl, 'prompt');
    const replyEl = part(trackEl, 'reply');
    lines(replyEl, 10);
    robot(scene, replyEl);
  },
  // The reply is waited for, begins, and is waited for again: a message lasts one wait.
  enableFlavorTexts: (scene, value) => {
    const trackEl = transcript(scene);
    part(trackEl, 'prompt');
    const { before, after } = moments(trackEl, 'waits');
    waiting(before, value ? 'sippingCoffee' : 'thinking');
    lines(after, 2);
    waiting(part(trackEl, 'waits-again'), value ? 'brewingIdeas' : 'thinking');
  },
  // Math is typeset as it streams in, or stays LaTeX until the block completes.
  deferMathRenderingDuringStreaming: (scene, value) => {
    const bubbleEl = speech(scene);
    const firstEl = part(bubbleEl, 'line');
    if (!value) {
      stream(firstEl, formula(bubbleEl), part(bubbleEl, 'line'));
      return;
    }
    const { before, after } = moments(bubbleEl, 'defers');
    const rawEl = code(before, FORMULA.raw);
    formula(after);
    stream(firstEl, rawEl, part(bubbleEl, 'line'));
  },
  // A widget can be used, so a pointer runs over the chart.
  enableWidgets: (scene, value) => {
    const bubbleEl = speech(scene);
    if (!value) {
      stream(...WIDGET_CODE.map(line => code(bubbleEl, line)));
      return;
    }
    const chartEl = chart(bubbleEl);
    chartEl.addClass('claudian-display-picture-chart--interactive');
    part(chartEl, 'pointer');
  },
  // The plugin takes over once the reply finishes.
  pluginRenderedFenceLanguages: (scene, value) => {
    const bubbleEl = speech(scene);
    const { before, after } = value ? moments(bubbleEl, 'finishes') : { before: bubbleEl, after: null };
    stream(...FENCE_CODE.map(line => code(before, line)));
    if (after) chart(after);
  },
  // An edit appears while it is being written, open or as its header alone, and the reply goes on below it.
  expandFileEditsByDefault: (scene, value) => {
    const trackEl = transcript(scene);
    const firstEl = part(trackEl, 'line');
    const editEl = trackEl.createDiv({ cls: 'claudian-write-edit-block' });
    stream(firstEl, editEl);
    const headerEl = editEl.createDiv({ cls: 'claudian-write-edit-header' });
    setIcon(headerEl.createDiv({ cls: 'claudian-write-edit-icon' }), getToolIcon(TOOL_EDIT));
    headerEl.createDiv({ cls: 'claudian-write-edit-name', text: TOOL_EDIT });
    headerEl.createDiv({ cls: 'claudian-write-edit-summary', text: 'week.md' });
    const statsEl = headerEl.createDiv({ cls: 'claudian-write-edit-stats claudian-display-picture-after' });
    statsEl.createSpan({ cls: 'added', text: '+1' });
    statsEl.createSpan({ text: ' ' });
    statsEl.createSpan({ cls: 'removed', text: '-1' });
    if (value) {
      const { before, after } = moments(editEl, 'finishes');
      before.createDiv({ cls: 'claudian-write-edit-loading', text: t('chat.tools.writing') });
      diff(after);
    }
    lines(part(trackEl, 'after'), 3);
  },
};

/** Pictures the part of Claudian that a display option changes, as it looks with this value. */
export function drawDisplayState(parent: HTMLElement, option: DisplayOption, value: DisplayValue, inEffect: boolean): void {
  const el = parent.createDiv({ cls: 'claudian-display-picture' });
  el.setCssProps({ '--claudian-picture-loop': `${LOOP_SECONDS}s` });
  PICTURES[option]({ el, awake: inEffect }, value);
}
