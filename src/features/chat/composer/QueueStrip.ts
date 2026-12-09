import { setIcon } from 'obsidian';

import type { ComposerShortcut } from '@/features/chat/composer/ComposerKeyIntent';
import type { QueuedMessage } from '@/features/chat/state/types';
import { t } from '@/i18n/i18n';

export interface QueueStripPipelineStage {
  readonly roleName: string;
  readonly prompt: string;
}

export interface QueueStripDraftRelayStage {
  readonly roleName: string | null;
}

export type QueueStripView =
  | { kind: 'queued'; message: QueuedMessage; canSteer: boolean; steerShortcut: ComposerShortcut }
  | { kind: 'steering'; message: QueuedMessage }
  | { kind: 'pipeline'; stages: readonly QueueStripPipelineStage[] }
  | { kind: 'draft-relay'; mode: 'delegate' | 'pipeline'; stages: readonly QueueStripDraftRelayStage[] };

export interface QueueStripActions {
  steer(): void;
  edit(): void;
  discard(): void;
  bypassDraft?(): void;
}

/** Renders the follow-up attached to the top of the composer; the queue owns every action. */
export function renderQueueStrip(el: HTMLElement, view: QueueStripView | null, actions: QueueStripActions): void {
  const active = el.ownerDocument.activeElement;
  const focusedAction = active && el.contains(active) ? active.getAttribute('data-queue-action') : null;
  el.empty();
  if (!view) {
    el.removeClass('claudian-visible-flex');
    el.addClass('claudian-hidden');
    return;
  }

  const tagText = view.kind === 'steering'
    ? t('chat.queue.steering')
    : view.kind === 'pipeline'
      ? t('chat.queue.relayTag')
      : view.kind === 'draft-relay'
        ? (view.mode === 'delegate' ? t('chat.workbench.delegateTag') : t('chat.queue.relayTag'))
        : t('chat.queue.queued');
  el.createSpan({
    cls: 'claudian-input-queue-strip-tag',
    text: tagText,
  });
  el.createSpan({
    cls: 'claudian-queue-indicator-text',
    text: view.kind === 'pipeline'
      ? formatPipelinePreview(view.stages)
      : view.kind === 'draft-relay'
        ? formatDraftRelaySummary(view.mode, view.stages)
        : formatQueuedMessagePreview(view.message),
  });

  if (view.kind === 'draft-relay') {
    const actionsEl = el.createDiv({ cls: 'claudian-queue-indicator-actions' });
    createIconButton(actionsEl, 'x', t('chat.workbench.bypassRelay'), 'bypass-relay').addEventListener('click', (event) => {
      event.stopPropagation();
      actions.bypassDraft?.();
    });
  } else if (view.kind === 'queued' || view.kind === 'pipeline') {
    const actionsEl = el.createDiv({ cls: 'claudian-queue-indicator-actions' });

    if (view.kind === 'queued' && view.canSteer) {
      const steerButton = actionsEl.createEl('button', {
        cls: 'claudian-queue-indicator-action',
        text: t('chat.queue.steerNow'),
      });
      steerButton.setAttribute('type', 'button');
      steerButton.setAttribute('aria-keyshortcuts', view.steerShortcut.ariaKeyShortcuts);
      steerButton.setAttribute('title', t('chat.queue.steerShortcut', { shortcut: view.steerShortcut.label }));
      steerButton.dataset.queueAction = 'steer';
      steerButton.addEventListener('click', (event) => {
        event.stopPropagation();
        actions.steer();
      });
    }

    createIconButton(actionsEl, 'pencil', t('chat.queue.edit'), 'edit').addEventListener('click', (event) => {
      event.stopPropagation();
      actions.edit();
    });
    createIconButton(actionsEl, 'trash-2', t('chat.queue.discard'), 'discard').addEventListener('click', (event) => {
      event.stopPropagation();
      actions.discard();
    });
  }

  el.addClass('claudian-visible-flex');
  el.removeClass('claudian-hidden');
  if (focusedAction) {
    Array.from(el.querySelectorAll<HTMLButtonElement>('[data-queue-action]'))
      .find(button => button.dataset.queueAction === focusedAction)?.focus({ preventScroll: true });
  }
}

function formatPipelinePreview(stages: readonly QueueStripPipelineStage[]): string {
  return stages
    .map((stage) => {
      const compactPrompt = stage.prompt.replace(/\s+/g, ' ').trim();
      if (!compactPrompt) return `@${stage.roleName}`;
      const snippet = compactPrompt.length > 18 ? `${compactPrompt.slice(0, 18)}...` : compactPrompt;
      return `@${stage.roleName}: ${snippet}`;
    })
    .join(' → ');
}

function formatDraftRelaySummary(
  mode: 'delegate' | 'pipeline',
  stages: readonly QueueStripDraftRelayStage[],
): string {
  if (mode === 'delegate') {
    const target = stages[0]?.roleName
      ? `@${stages[0].roleName}`
      : t('chat.workbench.primaryResponder');
    return t('chat.workbench.draftDelegateSummary', { role: target });
  }
  const chain = stages
    .map(stage => (stage.roleName ? `@${stage.roleName}` : t('chat.workbench.primaryResponder')))
    .join(' → ');
  return t('chat.workbench.draftRelaySummary', { chain });
}

function formatQueuedMessagePreview(message: QueuedMessage): string {
  const rawContent = (message.content || message.turnRequest.draftContent || '').trim();
  const preview = rawContent.length > 40
    ? rawContent.slice(0, 40) + '...'
    : rawContent;
  if ((message.turnRequest.images?.length ?? 0) > 0) {
    return preview ? `${preview} ${t('chat.queue.images')}` : t('chat.queue.images');
  }
  return preview;
}

function createIconButton(parentEl: HTMLElement, icon: string, label: string, action: string): HTMLElement {
  const button = parentEl.createEl('button', {
    cls: 'claudian-queue-indicator-icon-action',
    attr: {
      'aria-label': label,
      type: 'button',
    },
  });
  button.dataset.queueAction = action;
  setIcon(button, icon);
  return button;
}
