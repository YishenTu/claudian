import type { MessageSendMode, MessageSendStatus } from '@/core/messaging/messageDelivery';
import { isWeekday, type Weekday, WEEKDAYS } from '@/core/messaging/RepeatRule';
import {
  type SessionToolName,
  TOOL_CLAUDIAN_CREATE_SESSION,
  TOOL_CLAUDIAN_LIST_DESTINATIONS,
  TOOL_CLAUDIAN_LIST_PROFILES,
  TOOL_CLAUDIAN_READ_SESSION,
  TOOL_CLAUDIAN_SEND_MESSAGE,
} from '@/core/tools/toolNames';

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

export type SessionToolCreateSessionArgs = {
  readonly text: string;
  readonly profile?: string;
  readonly projectId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: string;
} & ({
  /** Start later, as a task of the user's: a UTC ISO 8601 time. */
  readonly at: string;
  /** Describes the task in the user's list. */
  readonly title: string;
  /** Runs again on these days, at the local time of `at`. */
  readonly repeatDays?: readonly Weekday[];
} | { readonly at?: undefined; readonly title?: undefined; readonly repeatDays?: undefined });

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

/** A session that will start at a set time; it has no id until then. */
export interface SessionToolScheduledSessionResult {
  readonly status: 'scheduled';
  readonly at: string;
}

/** A message saved to be sent at a set time. */
export type SessionToolScheduledMessageResult = SessionToolScheduledSessionResult & Omit<SessionToolSendMessageResult, 'status'>;

export interface SessionToolSendMessageResult {
  readonly sessionId: string;
  /** Recipient title at admission. */
  readonly title: string;
  /** Recipient provider id. */
  readonly provider: string;
  readonly status: MessageSendStatus;
}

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

export type SessionToolCall =
  | { readonly tool: typeof TOOL_CLAUDIAN_LIST_PROFILES }
  | { readonly tool: typeof TOOL_CLAUDIAN_CREATE_SESSION; readonly args: SessionToolCreateSessionArgs }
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
  /** Native tool-use id, when the transport carries one. */
  readonly nativeToolUseId?: string;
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
  projectId: { type: 'string', description: 'Filter by Claudian project id.' },
  query: { type: 'string', description: 'Match a substring of the session title, ignoring case.' },
  includeArchived: { type: 'boolean', description: 'Include archived sessions. They can be read but cannot receive messages.' },
  includeProjects: {
    type: 'boolean',
    description: 'Also return the non-archived Claudian projects a new session can start in. Defaults to false.',
  },
} as const satisfies Record<string, SessionToolProperty>;

const SEND_TIME_HINT = 'an ISO 8601 date and time such as "2030-01-31T09:00", local unless it has an offset. Check the current time first. It is sent only while Obsidian is open; if the time passes while it is closed, it is skipped.';

const SEND_MESSAGE_PROPERTIES = {
  sessionId: {
    type: 'string',
    description: `Recipient sessionId from ${TOOL_CLAUDIAN_LIST_DESTINATIONS}, or the session_id of a received message.`,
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
  text: { type: 'string', description: 'Self-contained task for the new session. It cannot see this conversation.' },
  at: { type: 'string', description: `Start the session later, at this future time: ${SEND_TIME_HINT} Requires title.` },
  title: { type: 'string', description: 'Short description of the task for the user\'s Scheduled list. Only with at. The new session does not see it.' },
  repeatDays: { type: 'string', description: `Repeat the task on these weekdays at the local time of "at", starting a new session each time. Comma-separated, such as "mon,wed,fri", or "${WEEKDAYS.join(',')}" for every day. Only with at.` },
  profile: { type: 'string', description: `Profile name from ${TOOL_CLAUDIAN_LIST_PROFILES} or <context_profile>. Cannot be combined with provider, model or reasoning.` },
  provider: { type: 'string', description: `Provider id. Requires model. ${LIST_OPTIONS_HINT}` },
  model: { type: 'string', description: `Model id for the specified or new-tab provider. ${LIST_OPTIONS_HINT}` },
  reasoning: { type: 'string', description: `Reasoning level for the chosen model. ${LIST_OPTIONS_HINT}` },
  projectId: { type: 'string', description: `Project whose instructions and memory the session uses. Defaults to the caller's project, if any. ${LIST_PROJECTS_HINT}` },
} as const satisfies Record<string, SessionToolProperty>;

const READ_SESSION_PROPERTIES = {
  sessionId: {
    type: 'string',
    description: `Session to read: a sessionId from ${TOOL_CLAUDIAN_LIST_DESTINATIONS}, the id of a <context_session>, or the session_id of a received message.`,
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
      'default marks what a new session uses when provider, model, or reasoning is omitted, and reasoning appears only for models with reasoning levels.',
      'With includeProjects: true, projects lists the non-archived projects as {projectId, name, current?}; current marks the calling session\'s project.',
    ].join(' '),
    inputSchema: { type: 'object', properties: LIST_DESTINATIONS_PROPERTIES, additionalProperties: false },
  },
  {
    name: TOOL_CLAUDIAN_SEND_MESSAGE,
    description: [
      'Send a message to an existing, non-archived Claudian chat session, now or at a set time.',
      'The message starts a turn or waits for the current turn, queued user input and pending interactions. Background tasks can continue.',
      'Returns {sessionId, title, provider, status} immediately, naming the recipient; it does not wait for the turn or a reply.',
      'status is "started" or "queued" for mailbox admission (delivery is not confirmed), "steered" when it joined the running turn, "uncertain" when a steer may or may not have arrived (do not resend),',
      '"interrupted" when running work was stopped (the message, if any, is next), or "idle" when an interrupt without text found nothing running.',
      'If messages are discarded before delivery, your next successful session tool result includes undeliveredMessages: [{sessionId, count}] by recipient.',
      'With at, it returns {sessionId, title, provider, status: "scheduled", at} and the message is sent then.',
      'A session can message itself only with at, for example to continue or check on something later.',
      'Messages from other sessions arrive wrapped in <session_message from="…" session_id="…">.',
      `Replying is optional: call ${TOOL_CLAUDIAN_SEND_MESSAGE} with that session_id only if a response is needed.`,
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
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: TOOL_CLAUDIAN_CREATE_SESSION,
    description: [
      'Start a Claudian session with a task, now, at a set time or repeatedly. Choose a profile by name or specify model options. Omitted options use new-tab defaults.',
      'Returns {sessionId, title, provider, status} on admission (started or queued), without waiting for a reply.',
      'With at, it returns {status: "scheduled", at}, the time of the first run, and the session is created then, as a task in the user\'s Scheduled list. That session is not told who scheduled it.',
      `The result stays in the new session, so request a reply in the task or read it later with ${TOOL_CLAUDIAN_READ_SESSION}.`,
    ].join(' '),
    inputSchema: { type: 'object', properties: CREATE_SESSION_PROPERTIES, required: ['text'], additionalProperties: false },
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

export function sessionChoiceError({ profile, provider, model, reasoning }: Pick<SessionToolCreateSessionArgs, 'profile' | 'provider' | 'model' | 'reasoning'>): string | undefined {
  if (profile !== undefined && (provider !== undefined || model !== undefined || reasoning !== undefined)) {
    return '"profile" cannot be combined with "provider", "model" or "reasoning".';
  }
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
  const spec = SESSION_TOOL_SPECS.find(item => item.name === rawName);
  if (!spec) {
    return { ok: false, error: `Unknown session tool "${rawName}".` };
  }
  const { name } = spec;
  const input = args ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Tool arguments must be an object.' };
  }
  const record = input as Record<string, unknown>;
  const properties = spec.inputSchema.properties;
  // Codex threads retain their original schemas. Accept legacy keys only at the decoding boundary.
  const legacy = name === TOOL_CLAUDIAN_SEND_MESSAGE ? ['provider', 'projectId']
    : name === TOOL_CLAUDIAN_LIST_DESTINATIONS ? ['project'] : [];
  const unexpected = Object.keys(record).find(key => !Object.hasOwn(properties, key) && !legacy.includes(key));
  if (unexpected !== undefined) {
    return { ok: false, error: `Unexpected argument "${unexpected}".` };
  }
  // Null is accepted as omitted: some native harnesses send null for absent optionals.
  if (name === TOOL_CLAUDIAN_LIST_PROFILES) return { ok: true, call: { tool: name } };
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
  const keys = ['sessionId', 'text', 'provider', 'model', 'reasoning', 'projectId', 'profile', 'title', 'repeatDays'] as const;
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
  const { title, repeatDays: repeatDaysText, ...rest } = fields;
  if (record.at !== undefined && record.at !== null) {
    const { sessionId } = fields;
    if (name === TOOL_CLAUDIAN_SEND_MESSAGE) {
      if (sessionId === undefined) return { ok: false, error: '"at" needs "sessionId".' };
      if (mode !== 'queue' || switches) return { ok: false, error: '"at" cannot be combined with "steer", "interrupt", "model" or "reasoning".' };
    }
    const time = decodeSendTime(record.at);
    if ('error' in time) return { ok: false, error: time.error };
    const args = { ...rest, text: fields.text!, at: time.at };
    const repeatDays = repeatDaysText?.split(',').map(day => day.trim().toLowerCase());
    if (repeatDays && !repeatDays.every(isWeekday)) {
      return { ok: false, error: `"repeatDays" must be a comma-separated list of ${WEEKDAYS.join(', ')}.` };
    }
    if (sessionId !== undefined) return { ok: true, call: { tool: TOOL_CLAUDIAN_SEND_MESSAGE, args: { ...args, sessionId } } };
    if (title === undefined) return { ok: false, error: '"at" needs "title".' };
    return { ok: true, call: { tool: TOOL_CLAUDIAN_CREATE_SESSION, args: { ...args, title, ...(repeatDays ? { repeatDays: [...new Set(repeatDays)] } : {}) } } };
  }
  if (title !== undefined || repeatDaysText !== undefined) return { ok: false, error: '"title" and "repeatDays" need "at".' };
  // Older Codex threads start a session by sending without a recipient.
  if (fields.sessionId === undefined) {
    return { ok: true, call: { tool: TOOL_CLAUDIAN_CREATE_SESSION, args: { ...rest, text: fields.text! } } };
  }
  return { ok: true, call: { tool: TOOL_CLAUDIAN_SEND_MESSAGE, args: {
    ...rest, sessionId: fields.sessionId, ...(mode !== 'queue' ? { mode } : {}),
  } } };
}
