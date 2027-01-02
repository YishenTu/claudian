import type { InboxMessageRef } from '@/core/messaging/InboxFiles';
import type { MessageSendMode, MessageSendStatus } from '@/core/messaging/messageDelivery';
import { isRepeatMinutes, isWeekday, MAX_REPEAT_MINUTES, type Weekday, WEEKDAYS } from '@/core/messaging/RepeatRule';
import {
  type SessionToolName,
  TOOL_CLAUDIAN_CONTEXT,
  TOOL_CLAUDIAN_CREATE_SESSION,
  TOOL_CLAUDIAN_INBOX,
  TOOL_CLAUDIAN_LIST_DESTINATIONS,
  TOOL_CLAUDIAN_LIST_PROFILES,
  TOOL_CLAUDIAN_LIST_TASKS,
  TOOL_CLAUDIAN_MANAGE_TASK,
  TOOL_CLAUDIAN_READ_SESSION,
  TOOL_CLAUDIAN_SCHEDULE,
  TOOL_CLAUDIAN_SEND_MESSAGE,
} from '@/core/tools/toolNames';
import type { ChatParticipants, ChatRole } from '@/core/types';

export type SessionToolSessionStatus = 'idle' | 'running' | 'awaiting-user';

export interface SessionToolSessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly provider: string;
  readonly status: SessionToolSessionStatus;
  /** Informational only: the focused view's active conversation. Never used for routing. */
  readonly active: boolean;
  /** Present only on the calling session's own row. */
  readonly self?: true;
  readonly lastActivityAt: string;
  readonly archived?: true;
}

export interface SessionToolListDestinationsArgs {
  readonly includeProviders: boolean;
  readonly projectId?: string;
  readonly query?: string;
  readonly includeArchived?: boolean;
  readonly limit: number;
  /** List only the calling session's live project members; the decoder sets it only when true. */
  readonly project?: boolean;
  /** Also list live projects for a new session; the decoder sets it only when true. */
  readonly includeProjects?: boolean;
}

export interface SessionToolProjectDestination {
  readonly projectId: string;
  readonly name: string;
  /** Present only on the calling session's project, which a new session joins when projectId is omitted. */
  readonly current?: true;
}

export interface SessionToolReasoningDestination {
  readonly options: readonly string[];
  /** Level a new session would use when reasoning is omitted. */
  readonly default: string;
}

export interface SessionToolModelDestination {
  readonly id: string;
  /** Model a new session uses when provider and model are omitted. */
  readonly default?: true;
  /** Present only for models with reasoning effort control. */
  readonly reasoning?: SessionToolReasoningDestination;
}

export interface SessionToolProviderDestination {
  readonly provider: string;
  /** Provider a new session would use when provider is omitted. */
  readonly default?: true;
  readonly models: readonly SessionToolModelDestination[];
}

export interface SessionToolDestinations {
  /** Most recently active first, capped at the requested limit. */
  readonly sessions: readonly SessionToolSessionSummary[];
  /** Present when more sessions exist than the limit allowed. */
  readonly truncated?: true;
  /** Enabled providers; present only when requested. */
  readonly providers?: readonly SessionToolProviderDestination[];
  /** Live, non-archived projects; present only when requested. */
  readonly projects?: readonly SessionToolProjectDestination[];
}

export interface SessionToolProfile {
  readonly name: string;
  readonly description: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoning: string | null;
  readonly permissionMode: string | null;
  readonly unavailable?: string;
}

export interface SessionToolCreateSessionArgs {
  readonly text: string;
  readonly intent?: 'delegate' | 'new_chat' | 'quick_chat';
  readonly profile?: string;
  readonly projectId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: string;
}

export interface SessionToolSendMessageArgs {
  readonly sessionId: string;
  /** Required except for an interrupt that only stops the recipient. */
  readonly text?: string;
  /** Send later: a UTC ISO 8601 time. Never combined with a mode or a switch. */
  readonly at?: string;
  readonly mode?: MessageSendMode;
  readonly model?: string;
  readonly reasoning?: string;
}

/** A message saved to be sent at a set time. */
export interface SessionToolScheduledMessageResult extends Omit<SessionToolSendMessageResult, 'status'> {
  readonly status: 'scheduled';
  readonly at: string;
}

/** Creates a task without `taskId`; otherwise replaces only the given fields of one. */
export interface SessionToolManageTaskArgs {
  readonly taskId?: string;
  /** Describes the task to the user. */
  readonly title?: string;
  readonly text?: string;
  /** When it runs: a UTC ISO 8601 time. A repeating task does not run before its day, and an interval is counted from it. */
  readonly at?: string;
  /** Null when it runs once. Days keep the local time of day. */
  readonly repeat?: { readonly days: readonly Weekday[] } | { readonly everyMinutes: number } | null;
  /** The session it continues. Otherwise it starts a new one, which the remaining options describe. */
  readonly sessionId?: string;
  readonly profile?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: string;
  readonly permissionMode?: string;
  /** Null for no project. */
  readonly projectId?: string | null;
  readonly state?: 'active' | 'paused' | 'deleted';
}

/** A task of the user's, in the fields that change it. */
export type SessionToolTask = {
  readonly taskId: string;
  readonly title: string;
  readonly text: string;
  readonly state: 'active' | 'paused';
  /** Its next run, or for a paused one when that would be. */
  readonly at: string;
  /** At most one of these. */
  readonly repeatDays?: string;
  readonly repeatMinutes?: number;
} & ({ readonly sessionId: string } | {
  readonly projectId?: string;
  /** Null when it was deleted. */
  readonly profile: string | null;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: string;
  readonly permissionMode?: string;
} | {
  readonly projectId?: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoning?: string;
  readonly permissionMode?: string;
});

export interface SessionToolDeletedTask {
  readonly taskId: string;
  readonly title: string;
  readonly state: 'deleted';
}

export interface SessionToolSendMessageResult {
  readonly sessionId: string;
  /** Recipient title at admission. */
  readonly title: string;
  /** Recipient provider id. */
  readonly provider: string;
  readonly status: MessageSendStatus;
}

export type SessionToolContextArgs =
  | { readonly action: 'get' | 'artifacts' }
  | { readonly action: 'participants'; readonly path?: string }
  | { readonly action: 'create_task'; readonly name: string }
  | { readonly action: 'create_task'; readonly path: string }
  | { readonly action: 'set_folder'; readonly path: string }
  | { readonly action: 'rename'; readonly title: string };

interface SessionContext {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly title: string;
  readonly vaultPath: string | null;
  readonly project: { readonly id: string; readonly name: string; readonly memoryPath: string } | null;
  readonly newChatDefault: 'orchestrator' | 'quick_chat';
}

export type SessionToolContextResult =
  | (SessionContext & (
    | { readonly role: 'quick_chat'; readonly orchestratorId: null; readonly folderPath: null; readonly notePath: null }
    | {
      readonly role: ChatRole;
      readonly orchestratorId: string;
      readonly folderPath: string | null;
      readonly notePath: string | null;
      readonly taskFolderLocation?: string;
    }
  ))
  | ChatParticipants
  | { readonly folderPath: string | null; readonly files: readonly string[]; readonly backlinks: readonly string[] };

export interface SessionToolReadSessionArgs {
  readonly sessionId: string;
  /** Session turn number; only turns before it are returned. Omitted for the latest turns. */
  readonly beforeTurn?: number;
}

export interface SessionToolReadSessionResult {
  readonly sessionId: string;
  readonly title: string;
  readonly provider: string;
  readonly status: SessionToolSessionStatus;
  /** Markdown transcript: a header, then each returned turn's prompt and final reply. */
  readonly content: string;
  /** First and last returned turn numbers; both 0 when no turn is returned. */
  readonly fromTurn: number;
  readonly toTurn: number;
  /** Completed turns in the session; a running turn is not counted. */
  readonly totalTurns: number;
}

export type SessionToolInboxArgs =
  | { readonly action: 'list' }
  | { readonly action: 'read'; readonly threadId: string }
  | ({ readonly action: 'send' } & InboxPost);

type InboxPost = {
  readonly text: string;
} & (
  | { readonly threadId?: never; readonly subject?: string }
  | { readonly threadId: string; readonly subject?: never }
);

interface InboxThreadSummary {
  readonly threadId: string;
  readonly subject: string;
  readonly messageCount: number;
  readonly lastMessageAt: number;
  readonly lastAuthor: 'user' | 'agent';
  readonly preview: string;
}

interface InboxEntry {
  readonly author: 'user' | 'agent';
  readonly at: number;
  readonly text: string;
}

export type SessionToolInboxResult =
  | InboxMessageRef
  | { readonly threads: readonly InboxThreadSummary[] }
  | {
    readonly threadId: string;
    readonly subject: string;
    readonly messages: readonly (InboxEntry & { readonly messageId: string; readonly replyTo?: string })[];
    readonly quotedHistory?: readonly (InboxEntry & { readonly title?: string })[];
  };

export type SessionToolCall =
  | { readonly tool: typeof TOOL_CLAUDIAN_INBOX; readonly args: SessionToolInboxArgs }
  | { readonly tool: typeof TOOL_CLAUDIAN_CONTEXT; readonly args: SessionToolContextArgs }
  | { readonly tool: typeof TOOL_CLAUDIAN_LIST_PROFILES }
  | { readonly tool: typeof TOOL_CLAUDIAN_CREATE_SESSION; readonly args: SessionToolCreateSessionArgs }
  | { readonly tool: typeof TOOL_CLAUDIAN_LIST_TASKS }
  | { readonly tool: typeof TOOL_CLAUDIAN_MANAGE_TASK; readonly args: SessionToolManageTaskArgs }
  | { readonly tool: typeof TOOL_CLAUDIAN_LIST_DESTINATIONS; readonly args: SessionToolListDestinationsArgs }
  | { readonly tool: typeof TOOL_CLAUDIAN_SEND_MESSAGE; readonly args: SessionToolSendMessageArgs }
  | { readonly tool: typeof TOOL_CLAUDIAN_READ_SESSION; readonly args: SessionToolReadSessionArgs };

export type SessionToolCallDecodeResult =
  | { readonly ok: true; readonly call: SessionToolCall }
  | { readonly ok: false; readonly error: string };

/** Transport-neutral tool result; adapters translate it into their native tool output. */
export interface SessionToolResult {
  readonly isError: boolean;
  readonly text: string;
}

export interface SessionToolCallRequest {
  /** Unvalidated native tool name. */
  readonly name: string;
  /** Unvalidated native arguments. */
  readonly args: unknown;
  /** Aborted when the native caller cancels the call or disconnects. */
  readonly signal: AbortSignal;
  /** Native request metadata, when the transport carries any. Providers read their own keys from it. */
  readonly meta?: Readonly<Record<string, unknown>>;
}

export type SessionToolCallHandler = (request: SessionToolCallRequest) => Promise<SessionToolResult>;

/** Plain type-and-description properties: some native schema dialects reject range keywords. */
interface SessionToolProperty {
  readonly type: 'string' | 'boolean' | 'integer';
  readonly description: string;
}

export interface SessionToolInputSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, SessionToolProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export interface SessionToolSpec {
  readonly name: SessionToolName;
  readonly description: string;
  readonly inputSchema: SessionToolInputSchema;
}

const LIST_LIMIT_DEFAULT = 50;
const LIST_OPTIONS_HINT = `Call ${TOOL_CLAUDIAN_LIST_DESTINATIONS} with includeProviders: true to see the options.`;
const LIST_PROJECTS_HINT = `Call ${TOOL_CLAUDIAN_LIST_DESTINATIONS} with includeProjects: true to see the options.`;

const LIST_DESTINATIONS_PROPERTIES = {
  includeProviders: {
    type: 'boolean',
    description: 'Also return the enabled providers with their models and reasoning levels for starting a new session. Defaults to false.',
  },
  limit: {
    type: 'integer',
    description: `Maximum number of sessions to return (positive integer). Defaults to ${LIST_LIMIT_DEFAULT}.`,
  },
  projectId: { type: 'string', description: 'Filter by Claudian project id. For project coordination, use the current project’s id unless the work spans projects.' },
  query: { type: 'string', description: 'Match a substring of the session title, ignoring case.' },
  includeArchived: { type: 'boolean', description: 'Include archived sessions. They can be read but cannot receive messages.' },
  includeProjects: {
    type: 'boolean',
    description: 'Also return the non-archived Claudian projects a new session can start in. Defaults to false.',
  },
} as const satisfies Record<string, SessionToolProperty>;

const SEND_TIME_HINT = 'an ISO 8601 date and time such as "2030-01-31T09:00", local unless it has an offset. Check the current time first. It is sent only while Obsidian is open; if it is closed then and for the next 10 minutes, it is skipped.';

const SEND_MESSAGE_PROPERTIES = {
  sessionId: {
    type: 'string',
    description: `Recipient sessionId from ${TOOL_CLAUDIAN_LIST_DESTINATIONS} or ${TOOL_CLAUDIAN_CONTEXT} (participants or relatedChats), or the session_id of a received message. Archived sessions cannot receive messages.`,
  },
  text: {
    type: 'string',
    description: 'Message for the recipient. Include everything it needs; it cannot see this conversation. Required, except that mode "interrupt" without text only stops the recipient.',
  },
  at: {
    type: 'string',
    description: `Send the message later, at this future time: ${SEND_TIME_HINT} Cannot be combined with steer, interrupt, model or reasoning.`,
  },
  mode: {
    type: 'string',
    description: [
      '"queue" (default): waits for the recipient\'s current turn and queued user input.',
      '"steer": added to the recipient\'s running turn; it is queued instead when there is no running turn to join.',
      '"interrupt": stops the recipient\'s current work like the user\'s Stop, then delivers the message first.',
    ].join(' '),
  },
  model: { type: 'string', description: `Model id on the recipient's provider. This switches that session's selection, which persists for later turns. ${LIST_OPTIONS_HINT}` },
  reasoning: { type: 'string', description: `Reasoning level supported by the target model. This switches that session's selection, which persists for later turns. ${LIST_OPTIONS_HINT}` },
} as const satisfies Record<string, SessionToolProperty>;

const CREATE_SESSION_PROPERTIES = {
  intent: {
    type: 'string',
    description: '"delegate" (default) assigns work toward the current goal to a child session. Workers share the task folder and project. '
      + '"new_chat" starts an independent conversation for a goal the user may want to revisit and steer separately. The current default determines whether it gets its own orchestrator for task tracking and artifacts. '
      + '"quick_chat" starts an independent conversation for a self-contained request without dedicated task tracking or artifact organization.',
  },
  text: { type: 'string', description: 'Self-contained assignment or opening request. The new session cannot see this transcript. Include relevant paths and edit boundaries. If you need a reply, request it explicitly.' },
  profile: { type: 'string', description: `Profile name from ${TOOL_CLAUDIAN_LIST_PROFILES} or <context_profile>. Use its saved setup unless the user explicitly requests a model or reasoning override.` },
  provider: { type: 'string', description: `Provider id. Requires model. ${LIST_OPTIONS_HINT}` },
  model: { type: 'string', description: `Model override for this session. Without a provider, prefer the profile’s provider or a unique available match. ${LIST_OPTIONS_HINT}` },
  reasoning: { type: 'string', description: `Reasoning level for the chosen model. ${LIST_OPTIONS_HINT}` },
  projectId: { type: 'string', description: `Defaults to the caller's project. Use new_chat or quick_chat to start in another project. ${LIST_PROJECTS_HINT}` },
} as const satisfies Record<string, SessionToolProperty>;

const MANAGE_TASK_PROPERTIES = {
  taskId: { type: 'string', description: 'Task id returned by list. Required for update, pause, resume and delete.' },
  title: { type: 'string', description: 'Short description for the user\'s Scheduled list. It is never sent.' },
  text: { type: 'string', description: 'Self-contained prompt delivered as a user message. Include any required paths, constraints, outcome and reporting request. Only an existing recipient retains its own conversation history.' },
  at: { type: 'string', description: `When to run. For a task that repeats on weekdays, its time of day, to the minute, and the first day it may run; for one that repeats at an interval, its next run: ${SEND_TIME_HINT}` },
  repeatDays: { type: 'string', description: `Weekdays to repeat on, comma-separated, such as "mon,wed,fri", or "${WEEKDAYS.join(',')}" for every day. "none" makes a repeating task run once. Cannot be combined with repeatMinutes.` },
  repeatMinutes: { type: 'integer', description: `Repeat every this many minutes, such as 120 for every 2 hours, day and night, counted from at: a whole number from 1 to ${MAX_REPEAT_MINUTES}. A task repeats either by weekday or at an interval, so this replaces its weekdays and repeatDays replaces this.` },
  sessionId: { type: 'string', description: `Existing session to continue. Find its ID with ${TOOL_CLAUDIAN_LIST_DESTINATIONS}, where self marks this session. A new task without sessionId starts a fresh ordinary session on every run. Omit new-session options when specifying a sessionId.` },
  profile: { type: 'string', description: `Profile name from ${TOOL_CLAUDIAN_LIST_PROFILES} or <context_profile>. Model, reasoning and permission overrides apply only to this schedule.` },
  provider: { type: 'string', description: `Provider id. Requires model. ${LIST_OPTIONS_HINT}` },
  model: { type: 'string', description: `Model id for the specified, current or default provider. ${LIST_OPTIONS_HINT}` },
  reasoning: { type: 'string', description: `Reasoning level for the model. ${LIST_OPTIONS_HINT}` },
  permissionMode: { type: 'string', description: 'Permission mode id of the provider. Defaults to the selected profile’s mode. In a mode that asks, a run can wait for the user\'s approval. An unknown id is rejected with the available ones.' },
  projectId: { type: 'string', description: `Project a new session joins, or "none". A new task defaults to the caller's project, if any. ${LIST_PROJECTS_HINT}` },
} as const satisfies Record<string, SessionToolProperty>;

const READ_SESSION_PROPERTIES = {
  sessionId: {
    type: 'string',
    description: `Use a sessionId from ${TOOL_CLAUDIAN_LIST_DESTINATIONS} or ${TOOL_CLAUDIAN_CONTEXT} (participants or relatedChats), the id of a <context_session>, or the session_id of a received message. Archived sessions can be read.`,
  },
  beforeTurn: {
    type: 'integer',
    description: 'Return only turns before this turn number, to page back from an earlier result\'s fromTurn. Omit for the latest turns.',
  },
} as const satisfies Record<string, SessionToolProperty>;

export const SESSION_TOOL_SPECS: readonly SessionToolSpec[] = [
  {
    name: TOOL_CLAUDIAN_LIST_DESTINATIONS,
    description: [
      'List Claudian sessions for reading or messaging and, on request, options for a new session.',
      'Returns {sessions, truncated?, providers?, projects?}.',
      'sessions is a list of {sessionId, title, provider, status, active, lastActivityAt (ISO 8601), archived?, self?}, most recently active first and capped by limit; truncated is true when more exist.',
      'status is "idle", "running", or "awaiting-user"; active marks the session the user is viewing; self: true marks the calling session, which can be messaged only at a set time.',
      'With includeProviders: true, providers lists the enabled providers as {provider, default?, models: [{id, default?, reasoning?: {options, default}}]};',
      'default marks the new-chat setup. Delegation can have a separate fallback profile, and reasoning appears only for models with reasoning levels.',
      'With includeProjects: true, projects lists the non-archived projects as {projectId, name, current?}; current marks the calling session\'s project.',
    ].join(' '),
    inputSchema: { type: 'object', properties: LIST_DESTINATIONS_PROPERTIES, additionalProperties: false },
  },
  {
    name: TOOL_CLAUDIAN_SEND_MESSAGE,
    description: [
      'Message an existing, non-archived session.',
      'Returns {sessionId, title, provider, status} immediately.',
      'started and queued indicate admission only.',
      'steered joined a running turn.',
      'uncertain means a steer may have arrived (do not resend).',
      'interrupted stopped work and put any supplied text next.',
      'idle means an interrupt without text found no running turn.',
      'Background tasks can continue.',
      'Discards appear as undeliveredMessages with sessionId and count on the next successful session tool result.',
      'With at, returns scheduled and the delivery time.',
      'Self-messaging requires at.',
      'Use at for a wait you initiate.',
      `Use ${TOOL_CLAUDIAN_SCHEDULE} for user-requested schedules in Claudian.`,
      'For a received <session_message>, use its session_id to reply when requested.',
      'Otherwise, reply at your discretion.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: SEND_MESSAGE_PROPERTIES,
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_CLAUDIAN_READ_SESSION,
    description: [
      'Read another Claudian chat session: each turn\'s user prompt and final reply, without tool calls or thinking.',
      'Use it for a session the user mentions as <context_session id="…">, or to check on a session you messaged.',
      'Returns {sessionId, title, provider, status, content, fromTurn, toTurn, totalTurns}; content is Markdown with turns numbered from 1.',
      'It holds the latest completed turns that fit; a turn still running is left out.',
      'When fromTurn is greater than 1, pass it as beforeTurn to read earlier turns.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: READ_SESSION_PROPERTIES,
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_CLAUDIAN_LIST_PROFILES,
    description: [
      `List profiles for ${TOOL_CLAUDIAN_CREATE_SESSION}.`,
      'Returns {profiles: [{name, description, provider, model, reasoning, permissionMode, unavailable?}]}.',
      'provider is the provider id. permissionMode is null when the provider has no permission modes.',
      'The unavailable field explains why a profile cannot be used.',
      'Use descriptions only for matching. Skip blank descriptions when choosing automatically. A user can still name such a profile.',
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: TOOL_CLAUDIAN_CREATE_SESSION,
    description: [
      'Start a Claudian session now. For delegation, honor explicit choices or choose a matching profile by description. Omit the selection for the delegation fallback. Independent chats use the new-chat profile.',
      'Returns {sessionId, title, provider, status} on admission (started or queued), without waiting for a reply.',
      `The result stays in the new session, so request a reply in the task or read it later with ${TOOL_CLAUDIAN_READ_SESSION}.`,
    ].join(' '),
    inputSchema: { type: 'object', properties: CREATE_SESSION_PROPERTIES, required: ['text'], additionalProperties: false },
  },
  {
    name: TOOL_CLAUDIAN_SCHEDULE,
    description: [
      'Manage the user’s scheduled prompts on this device. Private mail and messages between sessions are excluded.',
      `Obsidian must be open on this device for delivery. For a wait you decide on yourself, use ${TOOL_CLAUDIAN_SEND_MESSAGE} with at.`,
      'List returns each task’s taskId, title, text, state, next run in UTC, repetition and recipient settings.',
      'Each run sends a prompt as the user. The recipient does not automatically report back to you.',
      'Updating replaces only the supplied fields. New-session options switch an existing recipient to new sessions. Model adjustments keep the profile and its instructions.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'list takes no other arguments. create needs title, text and at. update needs taskId and changes. pause and resume apply to repeats. delete removes a task. Use only taskId for these last three.',
        },
        ...MANAGE_TASK_PROPERTIES,
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_CLAUDIAN_CONTEXT,
    description: [
      'Read live context for the calling session.',
      'No target session is needed.',
      'get returns sessionId, role, orchestratorId, optional parentSessionId, title, vaultPath, project, folderPath, notePath and newChatDefault.',
      'Workers see the orchestrator’s title.',
      'For role quick_chat only get is available and orchestratorId is null.',
      'Project is null or an object with id, name and memoryPath.',
      'Without a registered task folder, folderPath and notePath are null.',
      'The task note is Task.md.',
      'For orchestrators, taskFolderLocation is the default parent for new tasks. Changing it leaves folderPath unchanged.',
      'vaultPath is absolute or null without a local root. Other paths are vault-relative.',
      'newChatDefault is orchestrator or quick_chat for an independent new_chat.',
      'Project membership and folder registration are independent.',
      'Reading context creates nothing.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: [
            'get reads live context.',
            'participants lists your team and relatedChats sharing the exact folder across projects.',
            'A null folderPath means no folder was checked.',
            'Retry if incomplete.',
            'For a related chat, lastActivityAt and running include workers.',
            'running indicates work in progress on this device.',
            'Use session IDs to read or message participants.',
            'Archived chats are read-only.',
            'artifacts lists task-folder files, direct references from Task.md and backlinks.',
            'Read Task.md for display order and aliases.',
            'create_task creates a new folder and Task.md and registers it in one call. Supply a name unless the user requests a specific path.',
            'For an existing task, inspect it first and use set_folder to register its folder without changing any files.',
            'Only the orchestrator may use create_task, set_folder or rename. Each returns updated context.',
          ].join(' '),
        },
        name: { type: 'string', description: 'For create_task only. A single folder name under taskFolderLocation. Omit path.' },
        path: { type: 'string', description: 'Vault-relative task folder. For create_task, use instead of name only for a user-requested location. Give the full new folder path. For set_folder, give an existing folder, usually the one containing Task.md. Optional for participants to inspect another folder without registering it.' },
        title: { type: 'string', description: 'Required only for rename. New display name for the chat. User-chosen names are protected.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_CLAUDIAN_INBOX,
    description: [
      'Exchange Mail with the user.',
      'Only this session’s correspondence on this device is available, including archived threads.',
      'Listing and reading leave the user’s read and archive state private and unchanged.',
      'Queued or discarded letters stay out of the recipient’s history.',
      'A reply continues its thread.',
      'A forward starts a separate exchange with a snapshot through the selected message.',
      'Later messages in the original thread stay there.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: [
            'send returns threadId and messageId.',
            'list takes no other arguments and returns thread summaries newest first, including IDs, subjects, previews, authors, counts and activity times.',
            'Use it to recover a thread after losing context.',
            'read returns the exchange in chronological order and any forwarded snapshot in quotedHistory.',
          ].join(' '),
        },
        text: { type: 'string', description: 'Message body. Required for send only.' },
        subject: { type: 'string', description: 'Optional for a new thread. Defaults to the session title. Omit for a follow-up.' },
        threadId: { type: 'string', description: 'Required for read. For send, use the ID from a received letter, list or a previous send to follow up. Omit to start a new thread.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

export type SessionListFilters = Pick<SessionToolListDestinationsArgs, 'limit' | 'projectId' | 'query' | 'includeArchived'>;

/** Shared by the plugin API and tool decoder. A string is a validation error. */
export function decodeSessionListOptions(options: { [K in keyof SessionListFilters]?: unknown }): SessionListFilters | string {
  const { includeArchived = false, projectId, query } = options;
  const limit = options.limit ?? LIST_LIMIT_DEFAULT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) return '"limit" must be a positive integer.';
  if (typeof includeArchived !== 'boolean') return '"includeArchived" must be a boolean.';
  if (projectId !== undefined && (typeof projectId !== 'string' || !projectId.trim())) {
    return '"projectId" must be a non-empty string.';
  }
  if (query !== undefined && typeof query !== 'string') return '"query" must be a string.';
  return {
    limit, ...(projectId ? { projectId } : {}), ...(query ? { query } : {}), ...(includeArchived ? { includeArchived } : {}),
  };
}

export function sessionChoiceError({ provider, model }: Pick<SessionToolCreateSessionArgs, 'provider' | 'model'>): string | undefined {
  if (provider !== undefined && model === undefined) return '"provider" requires "model".';
}

const SEND_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

function isCalendarDay(day: string): boolean {
  const time = Date.parse(`${day}T00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(day);
}

/** A future send time in UTC, or a validation error. */
function decodeSendTime(value: unknown): { at: string } | { error: string } {
  // A date alone would be read as midnight UTC rather than local time, and February 30 as March 2.
  const time = typeof value === 'string' && SEND_TIME_PATTERN.test(value) && isCalendarDay(value.slice(0, 10))
    ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) return { error: '"at" must be an ISO 8601 date and time, such as "2030-01-31T09:00".' };
  const now = new Date();
  if (time <= now.getTime()) return { error: `"at" is in the past. It is now ${now.toString()}.` };
  return { at: new Date(time).toISOString() };
}

export function decodeSessionToolCall(rawName: string, args: unknown): SessionToolCallDecodeResult {
  // Older native sessions retain their initial tool names and schemas.
  const spec = SESSION_TOOL_SPECS.find(item => item.name === rawName);
  const name = rawName === TOOL_CLAUDIAN_LIST_TASKS || rawName === TOOL_CLAUDIAN_MANAGE_TASK ? rawName : spec?.name;
  if (!name) return { ok: false, error: `Unknown session tool "${rawName}".` };
  const input = args ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Tool arguments must be an object.' };
  }
  const record = input as Record<string, unknown>;
  const properties = name === TOOL_CLAUDIAN_MANAGE_TASK ? { ...MANAGE_TASK_PROPERTIES, state: true }
    : spec?.inputSchema.properties ?? {};
  // Codex threads retain their original schemas. Accept legacy keys only at the decoding boundary.
  const legacy = name === TOOL_CLAUDIAN_SEND_MESSAGE ? ['provider', 'projectId']
    : name === TOOL_CLAUDIAN_LIST_DESTINATIONS ? ['project'] : [];
  const unexpected = Object.keys(record).find(key => !Object.hasOwn(properties, key) && !legacy.includes(key));
  if (unexpected !== undefined) {
    return { ok: false, error: `Unexpected argument "${unexpected}".` };
  }
  // Null is accepted as omitted: some native harnesses send null for absent optionals.
  if (name === TOOL_CLAUDIAN_LIST_PROFILES || name === TOOL_CLAUDIAN_LIST_TASKS) return { ok: true, call: { tool: name } };
  if (name === TOOL_CLAUDIAN_MANAGE_TASK) return decodeManageTask(record);
  if (name === TOOL_CLAUDIAN_SCHEDULE) return decodeSchedule(record);
  if (name === TOOL_CLAUDIAN_INBOX) {
    const { action, text, subject, threadId } = record;
    if (action === 'list') {
      if (text != null || subject != null || threadId != null) return { ok: false, error: 'list takes no other arguments.' };
      return { ok: true, call: { tool: name, args: { action } } };
    }
    if (action === 'read') {
      if (text != null || subject != null || typeof threadId !== 'string' || !threadId.trim()) {
        return { ok: false, error: 'For read, provide only a non-empty threadId.' };
      }
      return { ok: true, call: { tool: name, args: { action, threadId } } };
    }
    if (action !== 'send') return { ok: false, error: 'Choose an inbox action: send, list or read.' };
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Provide non-empty inbox text.' };
    if (threadId != null) {
      if (subject != null || typeof threadId !== 'string' || !threadId.trim()) {
        return { ok: false, error: 'To follow up, provide a threadId without a subject.' };
      }
      return { ok: true, call: { tool: name, args: { action, text, threadId } } };
    }
    if (subject != null && (typeof subject !== 'string' || !subject.trim())) {
      return { ok: false, error: 'Provide a non-empty subject or omit it.' };
    }
    return { ok: true, call: { tool: name, args: { action, text, subject: subject?.trim() } } };
  }
  if (name === TOOL_CLAUDIAN_CONTEXT) {
    const { action, path, title, name: folderName } = record;
    if (folderName != null && action !== 'create_task') return { ok: false, error: '"name" is only for create_task.' };
    if (path != null && action !== 'set_folder' && action !== 'participants' && action !== 'create_task') {
      return { ok: false, error: '"path" is only for create_task, set_folder or participants.' };
    }
    if (title != null && action !== 'rename') return { ok: false, error: '"title" is only for rename.' };
    switch (action) {
      case 'get':
      case 'artifacts':
        return { ok: true, call: { tool: name, args: { action } } };
      case 'create_task':
        if (path != null) {
          if (folderName != null || typeof path !== 'string' || !path.trim()) {
            return { ok: false, error: 'Provide a task "name" or a user-requested folder "path", never both.' };
          }
          return { ok: true, call: { tool: name, args: { action, path } } };
        }
        if (typeof folderName !== 'string' || !folderName.trim()) {
          return { ok: false, error: 'create_task needs a folder "name".' };
        }
        return { ok: true, call: { tool: name, args: { action, name: folderName.trim() } } };
      case 'participants':
      case 'set_folder':
        if (action === 'participants' && path == null) return { ok: true, call: { tool: name, args: { action } } };
        if (typeof path !== 'string' || !path.trim()) return { ok: false, error: `${action} needs a non-empty "path".` };
        return { ok: true, call: { tool: name, args: { action, path } } };
      case 'rename':
        if (typeof title !== 'string' || !title.trim()) return { ok: false, error: 'rename needs a non-empty "title".' };
        return { ok: true, call: { tool: name, args: { action, title } } };
      default:
        return { ok: false, error: '"action" must be get, artifacts, participants, create_task, set_folder or rename.' };
    }
  }
  if (name === TOOL_CLAUDIAN_LIST_DESTINATIONS) {
    const includeProviders = record.includeProviders ?? false;
    if (typeof includeProviders !== 'boolean') {
      return { ok: false, error: '"includeProviders" must be a boolean.' };
    }
    const filters = decodeSessionListOptions({
      limit: record.limit, includeArchived: record.includeArchived ?? undefined,
      projectId: record.projectId ?? undefined, query: record.query ?? undefined,
    });
    if (typeof filters === 'string') return { ok: false, error: filters };
    const project = record.project ?? false;
    if (typeof project !== 'boolean') {
      return { ok: false, error: '"project" must be a boolean.' };
    }
    const includeProjects = record.includeProjects ?? false;
    if (typeof includeProjects !== 'boolean') {
      return { ok: false, error: '"includeProjects" must be a boolean.' };
    }
    return { ok: true, call: { tool: name, args: {
      ...filters, includeProviders, ...(project ? { project } : {}), ...(includeProjects ? { includeProjects } : {}),
    } } };
  }
  if (name === TOOL_CLAUDIAN_READ_SESSION) {
    const { sessionId } = record;
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return { ok: false, error: '"sessionId" must be a non-empty string.' };
    }
    const beforeTurn = record.beforeTurn ?? undefined;
    if (beforeTurn !== undefined && (typeof beforeTurn !== 'number' || !Number.isInteger(beforeTurn) || beforeTurn < 1)) {
      return { ok: false, error: '"beforeTurn" must be a positive integer.' };
    }
    return { ok: true, call: { tool: name, args: { sessionId, ...(beforeTurn !== undefined ? { beforeTurn } : {}) } } };
  }

  const mode = record.mode ?? 'queue';
  if (mode !== 'queue' && mode !== 'steer' && mode !== 'interrupt') {
    return { ok: false, error: '"mode" must be "queue", "steer" or "interrupt".' };
  }
  const keys = ['sessionId', 'text', 'provider', 'model', 'reasoning', 'projectId', 'profile'] as const;
  const fields: Partial<Record<typeof keys[number], string>> = {};
  for (const key of keys) {
    const value = record[key];
    if ((value === undefined || value === null) && (key !== 'text' || mode === 'interrupt')) continue;
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, error: `"${key}" must be a non-empty string.` };
    }
    fields[key] = value;
  }
  if (mode !== 'queue' && fields.sessionId === undefined) {
    return { ok: false, error: '"steer" and "interrupt" need "sessionId".' };
  }
  const switches = fields.model !== undefined || fields.reasoning !== undefined;
  if (mode === 'steer' && switches) {
    return { ok: false, error: '"model" and "reasoning" cannot be used with "steer"; the running turn keeps its own.' };
  }
  if (fields.text === undefined && switches) {
    return { ok: false, error: '"model" and "reasoning" need "text".' };
  }
  if (fields.sessionId !== undefined && fields.provider !== undefined) {
    return { ok: false, error: '"provider" applies only when "sessionId" is omitted.' };
  }
  if (fields.sessionId !== undefined && fields.projectId !== undefined) {
    return { ok: false, error: '"projectId" applies only when "sessionId" is omitted.' };
  }
  const conflict = sessionChoiceError(fields);
  if (conflict) return { ok: false, error: conflict };
  if (record.at !== undefined && record.at !== null) {
    const { sessionId, text } = fields;
    if (sessionId === undefined) return { ok: false, error: '"at" needs "sessionId".' };
    if (mode !== 'queue' || switches) return { ok: false, error: '"at" cannot be combined with "steer", "interrupt", "model" or "reasoning".' };
    const time = decodeSendTime(record.at);
    if ('error' in time) return { ok: false, error: time.error };
    return { ok: true, call: { tool: TOOL_CLAUDIAN_SEND_MESSAGE, args: { sessionId, text, at: time.at } } };
  }
  // Older Codex threads start a session by sending without a recipient.
  if (fields.sessionId === undefined) {
    const { intent } = record;
    if (intent != null && intent !== 'delegate' && intent !== 'new_chat' && intent !== 'quick_chat') {
      return { ok: false, error: '"intent" must be "delegate", "new_chat" or "quick_chat".' };
    }
    return { ok: true, call: { tool: TOOL_CLAUDIAN_CREATE_SESSION, args: {
      ...fields, text: fields.text!, ...(intent != null && { intent }),
    } } };
  }
  return { ok: true, call: { tool: TOOL_CLAUDIAN_SEND_MESSAGE, args: {
    ...fields, sessionId: fields.sessionId, ...(mode !== 'queue' ? { mode } : {}),
  } } };
}

const TASK_STATES = ['active', 'paused', 'deleted'] as const;

// Normalize both generations of the tool to the existing list and mutation operations.
function decodeSchedule({ action, ...fields }: Record<string, unknown>): SessionToolCallDecodeResult {
  const given = Object.keys(fields).filter(key => fields[key] != null);
  if (action === 'list') {
    if (given.length) return { ok: false, error: 'list takes no other arguments.' };
    return { ok: true, call: { tool: TOOL_CLAUDIAN_LIST_TASKS } };
  }
  if (action === 'create') {
    if (fields.taskId != null) return { ok: false, error: 'Omit taskId when creating a task.' };
    return decodeManageTask(fields);
  }
  if (action !== 'update' && action !== 'pause' && action !== 'resume' && action !== 'delete') {
    return { ok: false, error: 'Choose list, create, update, pause, resume or delete.' };
  }
  if (fields.taskId == null) return { ok: false, error: `${action} needs taskId.` };
  if (action === 'update') return decodeManageTask(fields);
  if (given.length !== 1) return { ok: false, error: `${action} takes only taskId.` };
  const state = { pause: 'paused', resume: 'active', delete: 'deleted' }[action];
  return decodeManageTask({ taskId: fields.taskId, state });
}

function decodeManageTask(record: Record<string, unknown>): SessionToolCallDecodeResult {
  const fields: { -readonly [K in Exclude<keyof SessionToolManageTaskArgs, 'at' | 'repeat' | 'state'>]?: string } = {};
  const given = Object.keys(record).filter(key => record[key] !== undefined && record[key] !== null);
  for (const key of ['taskId', 'title', 'text', 'sessionId', 'profile', 'provider', 'model', 'reasoning', 'permissionMode', 'projectId'] as const) {
    if (!given.includes(key)) continue;
    const value = record[key];
    if (typeof value !== 'string' || value.trim() === '') return { ok: false, error: `"${key}" must be a non-empty string.` };
    fields[key] = value;
  }
  const { taskId, sessionId } = fields;
  const missing = ['title', 'text', 'at'].filter(key => !given.includes(key));
  if (taskId === undefined && missing.length) return { ok: false, error: `A new task needs "${missing.join('", "')}". To change a task, pass "taskId".` };
  const state = TASK_STATES.find(item => item === record.state);
  if (given.includes('state')) {
    if (!state) return { ok: false, error: `"state" must be "${TASK_STATES.join('", "')}".` };
    if (taskId === undefined) return { ok: false, error: '"state" needs "taskId".' };
    if (state === 'deleted' && given.length > 2) return { ok: false, error: '"deleted" cannot be combined with other changes.' };
  }
  if (given.length === 1 && taskId !== undefined) return { ok: false, error: '"taskId" needs something to change.' };
  if (sessionId !== undefined && ['profile', 'provider', 'model', 'reasoning', 'permissionMode', 'projectId'].some(key => given.includes(key))) {
    return { ok: false, error: '"sessionId" cannot be combined with options for a new session.' };
  }
  const conflict = sessionChoiceError(fields);
  if (conflict) return { ok: false, error: conflict };
  const time = given.includes('at') ? decodeSendTime(record.at) : undefined;
  if (time && 'error' in time) return { ok: false, error: time.error };
  if (given.includes('repeatDays') && given.includes('repeatMinutes')) return { ok: false, error: '"repeatDays" cannot be combined with "repeatMinutes".' };
  const repeat = given.includes('repeatDays') ? decodeRepeatDays(record.repeatDays)
    : given.includes('repeatMinutes') ? decodeRepeatMinutes(record.repeatMinutes) : undefined;
  if (repeat && 'error' in repeat) return { ok: false, error: repeat.error };
  return { ok: true, call: { tool: TOOL_CLAUDIAN_MANAGE_TASK, args: {
    ...fields, ...(fields.projectId === 'none' ? { projectId: null } : {}), ...time, ...repeat, ...(state ? { state } : {}),
  } } };
}

type DecodedRepeat = Required<Pick<SessionToolManageTaskArgs, 'repeat'>> | { error: string };

function decodeRepeatMinutes(value: unknown): DecodedRepeat {
  return isRepeatMinutes(value) ? { repeat: { everyMinutes: value } } : { error: `"repeatMinutes" must be a whole number from 1 to ${MAX_REPEAT_MINUTES}.` };
}

function decodeRepeatDays(value: unknown): DecodedRepeat {
  const days = typeof value === 'string' ? value.split(',').map(day => day.trim().toLowerCase()) : [];
  if (days.length === 1 && days[0] === 'none') return { repeat: null };
  if (days.length && days.every(isWeekday)) return { repeat: { days: [...new Set(days)] } };
  return { error: `"repeatDays" must be a comma-separated list of ${WEEKDAYS.join(', ')}, or "none".` };
}
