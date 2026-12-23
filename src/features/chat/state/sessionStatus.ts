import type { TabAttention } from '@/features/chat/state/types';

/** A session state worth showing, most urgent first. */
const STATUS_KINDS = ['action-required', 'running', 'error', 'unread'] as const;
export type SessionStatusKind = typeof STATUS_KINDS[number];

/** Null where the indicator's own styles draw it. */
export const SESSION_STATUS_ICONS: Readonly<Record<SessionStatusKind, string | null>> = {
  'action-required': 'alert-circle',
  running: 'loader-2',
  error: 'x-circle',
  unread: null,
};

/** What a session shows while idle (null), working, or holding attention. */
export function sessionStatusKind(isRunning: boolean, attention: TabAttention | undefined): SessionStatusKind | null {
  if (attention?.kind === 'action-required') return 'action-required';
  if (isRunning) return 'running';
  if (attention?.kind === 'review') return attention.outcome === 'error' ? 'error' : 'unread';
  return null;
}

/** The state a group shows for its members. */
export function mostUrgentStatus(kinds: readonly (SessionStatusKind | null)[]): SessionStatusKind | null {
  return STATUS_KINDS.find(kind => kinds.includes(kind)) ?? null;
}
