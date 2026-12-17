import type { SessionToolSendStatus } from '@/core/session-tools/sessionToolSpecs';
import type { AskUserAnswers, ClaudianSettings } from '@/core/types';
import type { PendingInteractionSnapshot } from '@/features/chat/interactions/SessionInteractions';
import type {
  ClientCreatedSession,
  ClientCreateSessionOptions,
  ClientSendOptions,
  ClientSessionList,
  ClientSessionOptions,
  SessionMessagingService,
} from '@/features/chat/session-messaging/SessionMessagingService';
import type { OpenDraftOptions, ResolvedDraftOptions } from '@/features/chat/session-messaging/sessionOptionResolution';
import type { SessionSignal } from '@/features/chat/sessions/ChatSessionRuntime';
import type { ResponseProgress } from '@/features/chat/state/types';

/** Workspace event fired with `ClaudianTurnEndedEvent` when a session finishes its turn and any work it left running. */
export const CLAUDIAN_TURN_ENDED_EVENT = 'claudian:turn-ended';
/** Workspace event fired with `ClaudianTurnProgressEvent` for every streamed block change, as received. */
export const CLAUDIAN_TURN_PROGRESS_EVENT = 'claudian:turn-progress';
/** Workspace event fired with `ClaudianInteractionEvent` when an approval or question starts waiting for the user. */
export const CLAUDIAN_INTERACTION_REQUESTED_EVENT = 'claudian:interaction-requested';
/** Workspace event fired with `ClaudianInteractionEvent` when a request stops waiting, however it ended. */
export const CLAUDIAN_INTERACTION_SETTLED_EVENT = 'claudian:interaction-settled';

export interface ClaudianTurnEndedEvent {
  readonly sessionId: string;
}

export type ClaudianTurnProgressEvent = { readonly sessionId: string } & ResponseProgress;

export interface ClaudianInteractionEvent {
  readonly sessionId: string;
  readonly interactionId: string;
}

export type ClaudianPendingInteraction = PendingInteractionSnapshot;

/**
 * Experimental API for other plugins, reached as `app.plugins.getPlugin('realclaudian').api`.
 * Its shape may change in minor releases while `version` is 1.
 */
export interface ClaudianAPI {
  readonly version: 1;
  /** The session shown in the focused chat view. */
  getActiveSessionId(): string | null;
  /** Sessions most recently active first, with their status; archived sessions are omitted. */
  listSessions(options?: { limit?: number }): Promise<ClientSessionList>;
  /** Enabled providers, models, reasoning levels and live projects available for a new session. */
  listSessionOptions(): Promise<ClientSessionOptions>;
  /** Creates a background session and submits the first prompt as the user. */
  createSession(options: ClientCreateSessionOptions): Promise<ClientCreatedSession>;
  /** Focuses a fresh, optionally prefilled composer without submitting anything. */
  openDraft(options?: OpenDraftOptions): Promise<void>;
  /** Shows the session in a chat view, opening one when none exists; focus moves only when asked. */
  openSession(sessionId: string, options?: { focus?: boolean }): Promise<void>;
  /** Inserts text into the session's composer without submitting it; replaces the draft when `replace` is true. */
  insertComposerText(sessionId: string, text: string, options?: { replace?: boolean; focus?: boolean }): Promise<void>;
  /** Delivers text as the user's own prompt; `interrupt` without text only stops the session. */
  send(sessionId: string, options: ClientSendOptions): Promise<SessionToolSendStatus>;
  /** The last finished turn's final reply as Markdown; empty when none has finished. */
  read(sessionId: string): Promise<string>;
  /** Approvals and questions awaiting the user, with every option the prompt offers. */
  getPendingInteractions(sessionId: string): ClaudianPendingInteraction[];
  /** Answers a pending request as its on-screen prompt would; rejects answers the prompt would not accept. */
  answerInteraction(sessionId: string, interactionId: string, answers: AskUserAnswers): Promise<void>;
}

/**
 * Members that act in the user's name read the setting on every call, so toggling it applies without a reload.
 * Reading members stay available either way.
 */
export function createClaudianAPI(
  messaging: SessionMessagingService,
  views: {
    openDraft(options: ResolvedDraftOptions): Promise<void>;
    openSession(sessionId: string, options: { focus: boolean }): Promise<void>;
    insertComposerText(sessionId: string, text: string, options: { replace: boolean; focus: boolean }): Promise<void>;
  },
  getSettings: () => Readonly<Pick<ClaudianSettings, 'allowPluginAPIActions'>>,
): ClaudianAPI {
  const requireActionsAllowed = (): void => {
    if (getSettings().allowPluginAPIActions !== true) {
      throw new Error('Other plugins are not allowed to act through the Claudian API. The user can allow it in Claudian settings.');
    }
  };
  return Object.freeze({
    version: 1 as const,
    getActiveSessionId: () => messaging.getActiveSessionId(),
    listSessions: (options?: { limit?: number }) => messaging.listSessions(options),
    listSessionOptions: () => messaging.listSessionOptions(),
    createSession: async (options: ClientCreateSessionOptions) => {
      requireActionsAllowed();
      return messaging.createSession(options);
    },
    openDraft: async (options = {}) => {
      requireActionsAllowed();
      await views.openDraft(messaging.resolveDraft(options));
    },
    openSession: async (sessionId: string, options: { focus?: boolean } = {}) => {
      requireActionsAllowed();
      await messaging.requireSession(sessionId);
      await views.openSession(sessionId, { focus: options.focus === true });
    },
    insertComposerText: async (sessionId: string, text: string, options: { replace?: boolean; focus?: boolean } = {}) => {
      requireActionsAllowed();
      await messaging.requireSession(sessionId);
      await views.insertComposerText(sessionId, text, {
        replace: options.replace === true,
        focus: options.focus === true,
      });
    },
    send: async (sessionId: string, options: ClientSendOptions) => {
      requireActionsAllowed();
      return messaging.sendAsUser(sessionId, options);
    },
    read: (sessionId: string) => messaging.readLastReply(sessionId),
    getPendingInteractions: (sessionId: string) => messaging.getPendingInteractions(sessionId),
    answerInteraction: async (sessionId: string, interactionId: string, answers: AskUserAnswers) => {
      requireActionsAllowed();
      return messaging.answerInteraction(sessionId, interactionId, answers);
    },
  });
}

/** Maps a session signal to the workspace event other plugins observe. */
export function toClaudianWorkspaceEvent(
  sessionId: string,
  signal: SessionSignal,
): { name: string; payload: ClaudianTurnProgressEvent | ClaudianInteractionEvent } {
  if (signal.type === 'progress') {
    return { name: CLAUDIAN_TURN_PROGRESS_EVENT, payload: { sessionId, ...signal.progress } };
  }
  return {
    name: signal.pending ? CLAUDIAN_INTERACTION_REQUESTED_EVENT : CLAUDIAN_INTERACTION_SETTLED_EVENT,
    payload: { sessionId, interactionId: signal.interactionId },
  };
}
