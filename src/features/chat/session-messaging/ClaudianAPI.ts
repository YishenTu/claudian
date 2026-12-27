import type { MessageSendStatus } from '@/core/messaging/messageDelivery';
import type { SessionToolProfile } from '@/core/session-tools/sessionToolSpecs';
import type { AskUserAnswers, ClaudianSettings } from '@/core/types';
import type { PendingInteractionSnapshot } from '@/features/chat/interactions/SessionInteractions';
import type {
  ClientCreatedSession,
  ClientCreateSessionOptions,
  ClientSendOptions,
  ClientSessionList,
  ClientSessionListOptions,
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

export type OpenSessionOptions =
  | { readonly background?: false; readonly focus?: boolean }
  | { readonly background: true; readonly focus?: false };

/**
 * Experimental API for other plugins, reached as `app.plugins.getPlugin('realclaudian').api`.
 * Its shape may change in minor releases while `version` is 1.
 * Every member except `version` fails unless the user allows the plugin API in settings.
 */
export interface ClaudianAPI {
  readonly version: 1;
  /** The session shown in the focused chat view. */
  getActiveSessionId(): string | null;
  /** Sessions most recently active first, excluding archived sessions by default. */
  listSessions(options?: ClientSessionListOptions): Promise<ClientSessionList>;
  /** Profile choices and availability, without prompts. */
  listProfiles(): Promise<readonly SessionToolProfile[]>;
  /** Enabled providers, models, reasoning levels and live projects available for a new session. */
  listSessionOptions(): Promise<ClientSessionOptions>;
  /** Creates a background session and submits the first prompt as the user. */
  createSession(options: ClientCreateSessionOptions): Promise<ClientCreatedSession>;
  /** Focuses a fresh, optionally prefilled composer without submitting anything. */
  openDraft(options?: OpenDraftOptions): Promise<void>;
  /** Shows the session, or retains a background tab without navigating. */
  openSession(sessionId: string, options?: OpenSessionOptions): Promise<void>;
  /** Clears the session's review badge without opening it or answering interactions. */
  markRead(sessionId: string): Promise<void>;
  /** Delivers text as the user's own prompt; `interrupt` without text only stops the session. */
  send(sessionId: string, options: ClientSendOptions): Promise<MessageSendStatus>;
  /** The last finished turn's final reply as Markdown; empty when none has finished. */
  read(sessionId: string): Promise<string>;
  /** Approvals and questions awaiting the user, with every option the prompt offers. */
  getPendingInteractions(sessionId: string): ClaudianPendingInteraction[];
  /** Answers a pending request as its on-screen prompt would; rejects answers the prompt would not accept. */
  answerInteraction(sessionId: string, interactionId: string, answers: AskUserAnswers): Promise<void>;
}

type PluginAPISettings = Readonly<Pick<ClaudianSettings, 'allowPluginAPIActions'>>;

/** Governs every API member and workspace event. */
export function isPluginAPIAllowed(settings: PluginAPISettings): boolean {
  return settings.allowPluginAPIActions === true;
}

/** Every member reads the setting on each call, so toggling it applies without a reload. */
export function createClaudianAPI(
  messaging: SessionMessagingService,
  views: {
    openDraft(options: ResolvedDraftOptions): Promise<void>;
    openSession(sessionId: string, options: OpenSessionOptions): Promise<void>;
  },
  getSettings: () => PluginAPISettings,
): ClaudianAPI {
  const requireAllowed = (): void => {
    if (!isPluginAPIAllowed(getSettings())) {
      throw new Error('Other plugins are not allowed to use the Claudian API. The user can allow it in Claudian settings.');
    }
  };
  return Object.freeze({
    version: 1 as const,
    getActiveSessionId: () => {
      requireAllowed();
      return messaging.getActiveSessionId();
    },
    listSessions: async (options?: ClientSessionListOptions) => {
      requireAllowed();
      return messaging.listSessions(options);
    },
    listProfiles: async () => {
      requireAllowed();
      return messaging.listProfiles();
    },
    listSessionOptions: async () => {
      requireAllowed();
      return messaging.listSessionOptions();
    },
    createSession: async (options: ClientCreateSessionOptions) => {
      requireAllowed();
      return messaging.createSession(options);
    },
    openDraft: async (options = {}) => {
      requireAllowed();
      await views.openDraft(messaging.resolveDraft(options));
    },
    openSession: async (sessionId: string, options: OpenSessionOptions = {}) => {
      requireAllowed();
      const focus = options.focus === true;
      const background = options.background === true;
      if (background && focus) throw new Error('"background" and "focus" cannot both be true.');
      await messaging.requireSession(sessionId);
      await views.openSession(sessionId, background ? { background: true } : { focus });
    },
    markRead: async (sessionId: string) => {
      requireAllowed();
      await messaging.markRead(sessionId);
    },
    send: async (sessionId: string, options: ClientSendOptions) => {
      requireAllowed();
      return messaging.sendAsUser(sessionId, options);
    },
    read: async (sessionId: string) => {
      requireAllowed();
      return messaging.readLastReply(sessionId);
    },
    getPendingInteractions: (sessionId: string) => {
      requireAllowed();
      return messaging.getPendingInteractions(sessionId);
    },
    answerInteraction: async (sessionId: string, interactionId: string, answers: AskUserAnswers) => {
      requireAllowed();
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
