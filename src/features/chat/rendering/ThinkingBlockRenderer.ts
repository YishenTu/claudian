import { setIcon } from 'obsidian';

import { collapseElement, setupCollapsible } from '@/features/chat/rendering/collapsible';
import { t } from '@/i18n/i18n';

export type RenderContentFn = (el: HTMLElement, markdown: string) => Promise<void>;

export interface ThinkingBlockState {
  wrapperEl: HTMLElement;
  contentEl: HTMLElement;
  labelEl: HTMLElement;
  // Expansion is independent of streaming. Final Markdown is rendered on the next expansion.
  isExpanded: boolean;
  content:
    | { phase: 'streaming'; timer: number }
    | { phase: 'deferred'; render: () => void }
    | { phase: 'final' | 'released' };
}

export interface ThinkingBlockOptions {
  startTime: number;
  onToggle?: (isExpanded: boolean) => void;
}

interface ThinkingBlockElements {
  wrapperEl: HTMLElement;
  headerEl: HTMLElement;
  labelEl: HTMLElement;
  contentEl: HTMLElement;
}

function createThinkingBlockElements(parentEl: HTMLElement, label: string, content = ''): ThinkingBlockElements {
  const wrapperEl = parentEl.createDiv({ cls: 'claudian-thinking-block' });
  const headerEl = wrapperEl.createDiv({ cls: 'claudian-thinking-header' });
  const iconEl = headerEl.createSpan({ cls: 'claudian-thinking-icon', attr: { 'aria-hidden': 'true' } });
  setIcon(iconEl, 'brain');
  const labelEl = headerEl.createSpan({ cls: 'claudian-thinking-label' });
  labelEl.setText(label);
  const contentEl = wrapperEl.createDiv({ cls: 'claudian-thinking-content', text: content });
  return { wrapperEl, headerEl, labelEl, contentEl };
}

export function createThinkingBlock(
  parentEl: HTMLElement,
  options: ThinkingBlockOptions,
): ThinkingBlockState {
  const { wrapperEl, headerEl, labelEl, contentEl } = createThinkingBlockElements(parentEl, t('chat.thinking.active', { seconds: 0 }));
  wrapperEl.addClass('is-thinking');
  const { startTime } = options;

  // Start timer interval to update label every second
  const timerInterval = window.setInterval(() => {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    labelEl.setText(t('chat.thinking.active', { seconds: elapsed }));
  }, 1000);

  const state: ThinkingBlockState = {
    wrapperEl,
    contentEl,
    labelEl,
    content: { phase: 'streaming', timer: timerInterval },
    isExpanded: false,
  };

  setupCollapsible(wrapperEl, headerEl, contentEl, state, {
    onToggle: isExpanded => {
      if (isExpanded && state.content.phase === 'deferred') {
        const { render } = state.content;
        state.content = { phase: 'final' };
        render();
      }
      options.onToggle?.(isExpanded);
    },
  });

  return state;
}

export function finalizeThinkingBlock(
  state: ThinkingBlockState,
  durationSeconds: number,
  renderFinalContent?: () => void,
): void {
  if (state.content.phase !== 'streaming') return;
  window.clearInterval(state.content.timer);
  state.content = renderFinalContent ? { phase: 'deferred', render: renderFinalContent } : { phase: 'final' };

  state.wrapperEl.removeClass('is-thinking');
  // Update label to show final duration (without "...")
  state.labelEl.setText(t('chat.thinking.completed', { seconds: durationSeconds }));

  // Collapse when done and sync state
  const header = state.wrapperEl.querySelector('.claudian-thinking-header');
  if (header) {
    collapseElement(state.wrapperEl, header as HTMLElement, state.contentEl, state);
  }
}

export function cleanupThinkingBlock(state: ThinkingBlockState | null) {
  if (!state) return;
  if (state.content.phase === 'streaming') window.clearInterval(state.content.timer);
  state.content = { phase: 'released' };
}

export function renderStoredThinkingBlock(
  parentEl: HTMLElement,
  content: string,
  durationSeconds: number | undefined,
  renderContent: RenderContentFn
): HTMLElement {
  const label = durationSeconds !== undefined ? t('chat.thinking.completed', { seconds: durationSeconds }) : t('chat.thinking.label');
  const { wrapperEl, headerEl, contentEl } = createThinkingBlockElements(parentEl, label, content);
  setupCollapsible(wrapperEl, headerEl, contentEl, { isExpanded: false }, {
    onFirstExpand: () => {
      void renderContent(contentEl, content).catch(() => { contentEl.setText(content); });
    },
  });

  return wrapperEl;
}
