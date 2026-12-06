import type { ACPSessionNotification } from '@/providers/acp';

export const GROK_SESSION_UPDATE_NOTIFICATION_METHODS = [
  'x.ai/session/update',
  '_x.ai/session/update',
] as const;

/** A background task's start and end, each sent as its own method with a session update's shape. */
export const GROK_TASK_NOTIFICATION_METHODS = [
  '_x.ai/task_backgrounded',
  '_x.ai/task_completed',
] as const;

export const GROK_WRAPPED_SESSION_NOTIFICATION_METHOD = '_x.ai/session_notification';

const GROK_WRAPPED_SESSION_NOTIFICATION_NAME = 'x.ai/session_notification';

export function parseGrokSessionNotification(
  method: string,
  params: unknown,
): ACPSessionNotification | null {
  if ([...GROK_SESSION_UPDATE_NOTIFICATION_METHODS, ...GROK_TASK_NOTIFICATION_METHODS].some(candidate => candidate === method)) {
    return parseSessionNotification(params);
  }
  if (method !== GROK_WRAPPED_SESSION_NOTIFICATION_METHOD || !isRecord(params)) {
    return null;
  }
  // Grok 1.0.77 sends the notification itself; earlier builds wrapped it in an exact envelope.
  if (!('method' in params)) return parseSessionNotification(params);
  if (params.method !== GROK_WRAPPED_SESSION_NOTIFICATION_NAME) {
    return null;
  }
  return parseSessionNotification(params.params);
}

function parseSessionNotification(value: unknown): ACPSessionNotification | null {
  if (!isRecord(value) || !isRecord(value.update)) {
    return null;
  }
  if (typeof value.sessionId !== 'string' || !value.sessionId.trim()) {
    return null;
  }
  return value as unknown as ACPSessionNotification;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
