import { mostUrgentStatus, SESSION_STATUS_ICONS, type SessionStatusKind, sessionStatusKind } from '@/features/chat/state/sessionStatus';
import type { TabAttention } from '@/features/chat/state/types';
import { getDateLocale, t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';

export type HistoryConversationOpenState = 'closed' | 'open' | 'current';

export type HistoryConversationStatus = {
  openState: HistoryConversationOpenState;
  isRunning: boolean;
  attention?: TabAttention;
  location?: 'current-view' | 'other-view';
  tabIndex?: number;
};

/** Surface flags that decide how a session row presents its status. */
export interface SessionStatusDisplay {
  showAttentionState?: boolean;
  showOpenStateLabels?: boolean;
  sessionScope?: 'active' | 'archived';
}

const INDICATOR_LABELS: Readonly<Record<SessionStatusKind, TranslationKey>> = {
  'action-required': 'chat.sessions.status.needsYourInput',
  error: 'chat.sessions.status.error',
  running: 'chat.sessions.status.running',
  unread: 'chat.sessions.status.unread',
};

/** Archived rows never present attention, even when their tab still carries it. */
export function canShowAttention(display: SessionStatusDisplay): boolean {
  return display.showAttentionState === true && display.sessionScope !== 'archived';
}

export function isCompletedReview(attention: TabAttention | undefined): boolean {
  return attention?.kind === 'review' && attention.outcome === 'completed';
}

/**
 * Badges replace open-state labels; they only appear when the surface hides those labels. A row
 * shows its most urgent badge: waiting, then running, then error, then unread.
 */
export function sessionIndicatorKind(
  status: HistoryConversationStatus,
  display: SessionStatusDisplay,
): SessionStatusKind | null {
  if (display.showOpenStateLabels !== false) return null;

  return sessionStatusKind(status.isRunning, canShowAttention(display) ? status.attention : undefined);
}

/** A group shows its most urgent member badge, in the same order as a row. */
export function groupIndicatorKind(
  statuses: readonly HistoryConversationStatus[],
  display: SessionStatusDisplay,
): SessionStatusKind | null {
  return mostUrgentStatus(statuses.map(status => sessionIndicatorKind(status, display)));
}

export function indicatorPresentation(kind: SessionStatusKind): {
  icon: string | null;
  label: string;
} {
  return { icon: SESSION_STATUS_ICONS[kind], label: t(INDICATOR_LABELS[kind]) };
}

/** A row that labels its state says the session waits for the user, which outranks its running turn. */
export function showsNeedsInput(status: HistoryConversationStatus, display: SessionStatusDisplay): boolean {
  return display.showOpenStateLabels !== false && status.attention?.kind === 'action-required';
}

export function sessionItemIcon(
  openState: HistoryConversationOpenState,
  isRunning: boolean,
  needsInput: boolean,
): string {
  if (needsInput) return SESSION_STATUS_ICONS['action-required']!;
  if (isRunning) return 'loader-2';
  if (openState === 'current') return 'message-square-dot';
  return 'message-square';
}

export function sessionStatusText(
  status: HistoryConversationStatus,
  timestamp: number,
  showOpenStateLabels: boolean,
): string {
  const { openState, isRunning, tabIndex } = status;
  const location = status.location ?? 'current-view';

  if (!showOpenStateLabels) return formatSessionDate(timestamp);
  if (status.attention?.kind === 'action-required') return t('chat.sessions.status.needsInput');

  if (openState !== 'closed' && location === 'other-view') {
    return t(isRunning ? 'chat.sessions.status.runningElsewhere' : 'chat.sessions.status.openElsewhere');
  }

  if (isRunning) {
    if (openState === 'closed') return t('chat.sessions.status.running');
    if (tabIndex !== undefined) return t('chat.sessions.status.runningInTab', { index: tabIndex });
    return t(openState === 'current' ? 'chat.sessions.status.runningInCurrentTab' : 'chat.sessions.status.runningInSomeTab');
  }

  switch (openState) {
    case 'current':
      return tabIndex === undefined
        ? t('chat.sessions.current')
        : t('chat.sessions.status.currentTab', { index: tabIndex });
    case 'open':
      return tabIndex === undefined
        ? t('chat.sessions.status.openInSomeTab')
        : t('chat.sessions.status.openInTab', { index: tabIndex });
    case 'closed':
      return formatSessionDate(timestamp);
  }
}

/** Today's sessions show their time; older sessions show their month and day. */
export function formatSessionDate(timestamp: number, now: Date = new Date()): string {
  const date = new Date(timestamp);
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(getDateLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return date.toLocaleDateString(getDateLocale(), { month: 'short', day: 'numeric' });
}
