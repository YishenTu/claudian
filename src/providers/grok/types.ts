import * as path from 'path';

import { trimmedStringOrUndefined } from '@/utils/plainData';

export interface GrokProviderState {
  historySessionId?: string;
  historyResumeAt?: string;
  forkSource?: GrokForkSource;
  forkSourceSessionDirectory?: string;
  nativeConversationContextEstablished?: boolean;
  sessionDirectory?: string;
}

export interface GrokForkSource {
  resumeAt: string;
  sessionId: string;
}

export function parseGrokProviderState(value: unknown): GrokProviderState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const record = value as Record<string, unknown>;
  const forkSource = parseForkSource(record.forkSource);
  const forkSourceSessionDirectory = parseAbsolutePath(record.forkSourceSessionDirectory);
  const nativeConversationContextEstablished = typeof record.nativeConversationContextEstablished
    === 'boolean'
    ? record.nativeConversationContextEstablished
    : undefined;
  const sessionDirectory = parseAbsolutePath(record.sessionDirectory);
  return {
    ...(trimmedStringOrUndefined(record.historySessionId) ? { historySessionId: trimmedStringOrUndefined(record.historySessionId) } : {}),
    ...(trimmedStringOrUndefined(record.historyResumeAt) ? { historyResumeAt: trimmedStringOrUndefined(record.historyResumeAt) } : {}),
    ...(forkSource ? { forkSource } : {}),
    ...(forkSourceSessionDirectory ? { forkSourceSessionDirectory } : {}),
    ...(nativeConversationContextEstablished !== undefined
      ? { nativeConversationContextEstablished }
      : {}),
    ...(sessionDirectory ? { sessionDirectory } : {}),
  };
}

export function buildPersistedGrokProviderState(
  state: GrokProviderState,
): GrokProviderState | undefined {
  const persisted = parseGrokProviderState(state);
  return Object.keys(persisted).length > 0 ? persisted : undefined;
}

function parseForkSource(value: unknown): GrokForkSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const sessionId = trimmedStringOrUndefined(record.sessionId);
  const resumeAt = trimmedStringOrUndefined(record.resumeAt);
  return sessionId && resumeAt ? { resumeAt, sessionId } : undefined;
}

function parseAbsolutePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return isAbsolutePath(normalized) ? normalized : undefined;
}

function isAbsolutePath(value: string): boolean {
  return Boolean(value) && (path.posix.isAbsolute(value) || path.win32.isAbsolute(value));
}
