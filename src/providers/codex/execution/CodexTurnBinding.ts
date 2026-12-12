import { isTokenCount } from '@/core/types';
import type {
  ThreadStatusChangedNotification,
  TurnCompletedNotification,
  TurnStartedNotification,
} from '@/providers/codex/runtime/codexAppServerTypes';
import type { CodexNotificationRouter } from '@/providers/codex/runtime/CodexNotificationRouter';
import { trimmedStringOrNull } from '@/utils/plainData';

import type { CodexActiveRun, TurnCompletion } from './CodexActiveRun';
import type { CodexCompletionRecovery } from './CodexCompletionRecovery';

export interface CodexTurnBindingHost {
  activeRun(): CodexActiveRun | null;
  /** A native turn of the active run proves Codex accepted it. */
  turnAccepted(active: CodexActiveRun): void;
}

/**
 * Binds the active run to its native turn and admits that turn's notifications.
 *
 * Notifications can precede the turn-start response, so notifications arriving before
 * the native turn is known are buffered and replayed through the same fence once a
 * `turn/started` event, a scoped notification, or the response identifies the turn.
 */
export class CodexTurnBinding {
  #router: CodexNotificationRouter | null = null;

  constructor(
    private readonly host: CodexTurnBindingHost,
    private readonly recovery: CodexCompletionRecovery,
  ) {}

  /** Starts projecting the run's turn; earlier buffered notifications belong to no turn. */
  begin(active: CodexActiveRun, threadId: string, router: CodexNotificationRouter): void {
    active.native = { phase: 'ready', threadId, pending: [] };
    this.#router = router;
    router.beginTurn();
  }

  release(): void {
    this.#router?.endTurn();
    this.#router = null;
  }

  /** Returns whether the native turn belongs to the active run, binding it on first sight. */
  observe(threadId: string, nativeTurnId: string): boolean {
    const active = this.host.activeRun();
    if (
      !active
      || active.run.isTerminal
      || active.run.isCancellationRequested
      || active.native.phase === 'preparing'
      || active.native.threadId !== threadId
    ) {
      return false;
    }
    const native = active.native;
    if ('turnId' in native) return native.turnId === nativeTurnId;

    active.native = { phase: 'bound', threadId, turnId: nativeTurnId, responseTokens: new Map() };
    this.host.turnAccepted(active);
    active.run.emit({ type: 'turn_started', accepted: true, nativeTurnId });
    for (const { method, params } of native.pending) this.#deliver(active, method, params);
    this.recovery.turnObserved(active);
    return true;
  }

  /** Admits a parent-thread notification for the active run. */
  handleNotification(method: string, params: unknown): void {
    const active = this.host.activeRun();
    if (!active || active.run.isTerminal || active.run.isCancellationRequested) return;
    const native = active.native;
    if (native.phase === 'preparing') return;
    if (method === 'turn/started') {
      const started = params as TurnStartedNotification;
      this.observe(started.threadId, started.turn.id);
      return;
    }

    if (method === 'thread/status/changed') {
      const changed = params as ThreadStatusChangedNotification;
      if (changed.threadId !== native.threadId) return;
      if (changed.status.type === 'idle') {
        this.recovery.observeIdle(active);
      } else {
        this.recovery.cancel();
      }
      return;
    }

    if (!('turnId' in native)) {
      native.pending.push({ method, params });
      return;
    }
    this.#deliver(active, method, params);
  }

  #deliver(active: CodexActiveRun, method: string, params: unknown): void {
    const native = active.native;
    if (!('turnId' in native)) return;
    const scope = extractNotificationScope(method, params);
    if (scope && (scope.threadId !== native.threadId || scope.turnId !== native.turnId)) return;
    if (method === 'turn/completed') {
      this.recovery.cancel();
      active.native = { ...native, phase: 'completed', completion: readTurnCompletion(params as TurnCompletedNotification) };
    } else if (method === 'rawResponse/completed' && params && typeof params === 'object') {
      const response = params as { threadId?: string; turnId?: string; responseId?: string; usage?: { outputTokens?: unknown } };
      if (response.threadId === native.threadId && response.turnId === native.turnId && response.responseId) {
        native.responseTokens.set(response.responseId, isTokenCount(response.usage?.outputTokens) ? response.usage.outputTokens : undefined);
      }
    }
    this.#router?.handleNotification(method, params);
  }
}

export function extractNotificationScope(
  method: string,
  params: unknown,
): { threadId: string; turnId: string } | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return null;
  }
  const notification = params as Record<string, unknown>;
  const threadId = trimmedStringOrNull(notification.threadId);
  if (!threadId) return null;
  if (method === 'turn/completed' || method === 'turn/started') {
    const turn = notification.turn;
    const turnId = turn && typeof turn === 'object' && !Array.isArray(turn)
      ? trimmedStringOrNull((turn as Record<string, unknown>).id)
      : null;
    return turnId ? { threadId, turnId } : null;
  }
  const turnId = trimmedStringOrNull(notification.turnId)
    ?? trimmedStringOrNull(notification.turn_id);
  return turnId ? { threadId, turnId } : null;
}

function readTurnCompletion(completed: TurnCompletedNotification): TurnCompletion {
  return {
    status: completed.turn.status === 'inProgress'
      ? 'failed'
      : completed.turn.status,
    durationMs: completed.turn.durationMs,
    ...(completed.turn.error?.message
      ? { errorMessage: completed.turn.error.message }
      : {}),
  };
}
