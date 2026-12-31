import { isRepeatMinutes, isWeekday } from '@/core/messaging/RepeatRule';
import type { ChatRole, ToolCallInfo } from '@/core/types';
import { createSessionLink } from '@/features/chat/rendering/sessionLinks';
import { getInputText, renderLinesExpanded } from '@/features/chat/rendering/tools/toolContentPrimitives';
import { formatRepeatDays, formatRepeatInterval } from '@/features/chat/utils/repeatText';
import { getLocale, t } from '@/i18n/i18n';
import { asRecord } from '@/utils/plainData';

/**
 * Session tool cards read the neutral JSON result stored on the tool call, so live cards and
 * history replay render alike. Every field is optional here: older results predate some fields,
 * and anything unparseable (including error results) falls back to the raw result text.
 */

type ToolSnapshot = Pick<ToolCallInfo, 'input' | 'result'> & Partial<Pick<ToolCallInfo, 'status'>>;

interface SessionRow {
  sessionId: string;
  title: string;
  role?: ChatRole;
  self: boolean;
  archived: boolean;
}

interface Destinations {
  sessions: SessionRow[];
  truncated: boolean;
  hasProviders: boolean;
}

interface SendResult {
  sessionId: string;
  title?: string;
  provider?: string;
  /** When a scheduled message will be sent. */
  at?: string;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function parseResult(tool: ToolSnapshot): Record<string, unknown> | null {
  if (tool.status === 'error' || tool.status === 'blocked' || !tool.result) return null;
  try {
    return asRecord(JSON.parse(tool.result));
  } catch {
    return null;
  }
}

function parseSessionRow(value: unknown): SessionRow | null {
  const row = asRecord(value);
  const sessionId = optionalString(row?.sessionId);
  if (!row || !sessionId) return null;
  return {
    sessionId,
    title: optionalString(row.title) ?? sessionId,
    role: row.role === 'orchestrator' || row.role === 'worker' ? row.role : undefined,
    self: row.self === true,
    archived: row.archived === true,
  };
}

function parseDestinations(tool: ToolSnapshot): Destinations | null {
  const result = parseResult(tool);
  if (!result || !Array.isArray(result.sessions)) return null;
  return {
    sessions: result.sessions.map(parseSessionRow).filter((row): row is SessionRow => row !== null),
    truncated: result.truncated === true,
    hasProviders: Array.isArray(result.providers) && result.providers.length > 0,
  };
}

function parseSendResult(tool: ToolSnapshot): SendResult | null {
  const result = parseResult(tool);
  const sessionId = optionalString(result?.sessionId);
  const at = optionalString(result?.at);
  if (!result || !sessionId) return null;
  return { sessionId, title: optionalString(result.title), provider: optionalString(result.provider), at };
}

/** Starts a list of labeled values; the returned function adds one and returns the element for its value. */
function createFields(root: HTMLElement): (label: string) => HTMLElement {
  const fields = root.createEl('dl', { cls: 'claudian-session-tool-fields' });
  return (label) => {
    fields.createEl('dt', { text: label });
    return fields.createEl('dd');
  };
}

function renderRawResult(container: HTMLElement, tool: ToolSnapshot): void {
  renderLinesExpanded(container, tool.result ?? '', 20);
}

function addBadge(parent: HTMLElement, text: string, modifier: string): void {
  parent.createSpan({ cls: `claudian-session-tool-badge claudian-session-tool-badge--${modifier}`, text });
}

// ============================================
// claudian_context and claudian_list_destinations
// ============================================

function renderSessionRows(root: HTMLElement, sessions: SessionRow[]): void {
  if (sessions.length === 0) {
    root.createDiv({ cls: 'claudian-tool-empty', text: t('chat.sessionTools.noSessions') });
  } else {
    const list = root.createEl('ul', { cls: 'claudian-session-tool-list' });
    for (const session of sessions) {
      const row = list.createEl('li', { cls: 'claudian-session-tool-row' });
      // The caller's own row names the transcript being read; it needs no link to itself.
      if (session.self) {
        row.createSpan({ cls: 'claudian-session-tool-title', text: session.title });
      } else {
        createSessionLink(row, { sessionId: session.sessionId, text: session.title, cls: 'claudian-session-tool-title', tooltip: false });
      }
      if (session.role) addBadge(row, t(session.role === 'orchestrator'
        ? 'chat.sessionTools.orchestrator' : 'chat.sessionTools.worker'), 'role');
      if (session.archived) addBadge(row, t('chat.sessionTools.archived'), 'archived');
      if (session.self) addBadge(row, t('chat.sessionTools.thisSession'), 'self');
    }
  }
}

export function renderContextContent(container: HTMLElement, tool: ToolSnapshot): void {
  const result = parseResult(tool);
  if (!result) return renderRawResult(container, tool);
  if (Array.isArray(result.participants)) {
    const rows = result.participants.map(parseSessionRow).filter((row): row is SessionRow => row !== null);
    const root = container.createDiv({ cls: 'claudian-session-tool' });
    renderSessionRows(root, rows);
    if (result.incomplete === true) {
      root.createDiv({ cls: 'claudian-session-tool-note', text: t('chat.sessionTools.participantsIncomplete') });
    }
    return;
  }
  if (result.folderPath !== null && typeof result.folderPath !== 'string') return renderRawResult(container, tool);
  const addField = createFields(container.createDiv({ cls: 'claudian-session-tool' }));
  if (typeof result.title === 'string') addField(t('chat.scheduled.taskTitle')).setText(result.title);
  addField(t('chat.sessionTools.taskFolder')).setText(result.folderPath ?? t('common.none'));
  for (const [label, paths] of [
    [t('chat.sessionTools.artifactFiles'), result.files],
    [t('chat.sessionTools.backlinks'), result.backlinks],
  ] as const) {
    if (!Array.isArray(paths)) continue;
    const field = addField(label);
    if (!paths.length) field.setText(t('common.none'));
    else {
      const list = field.createEl('ul', { cls: 'claudian-session-tool-list' });
      for (const path of paths) if (typeof path === 'string') list.createEl('li', { text: path });
    }
  }
}

export function renderListDestinationsContent(container: HTMLElement, tool: ToolSnapshot): void {
  const destinations = parseDestinations(tool);
  if (!destinations) return renderRawResult(container, tool);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  renderSessionRows(root, destinations.sessions);
  if (destinations.truncated) {
    root.createDiv({ cls: 'claudian-session-tool-note', text: t('chat.sessionTools.truncated') });
  }
  // The catalog is for the agent; the user already knows their enabled models.
  if (destinations.hasProviders) {
    root.createDiv({ cls: 'claudian-session-tool-note', text: t('chat.sessionTools.providersIncluded') });
  }
}

// ============================================
// claudian_list_profiles
// ============================================

export function renderListProfilesContent(container: HTMLElement, tool: ToolSnapshot): void {
  const profiles = parseResult(tool)?.profiles;
  if (!Array.isArray(profiles)) return renderRawResult(container, tool);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  if (!profiles.length) {
    root.createDiv({ cls: 'claudian-tool-empty', text: t('chat.sessionTools.noProfiles') });
    return;
  }
  const list = root.createEl('ul', { cls: 'claudian-session-tool-list' });
  for (const value of profiles) {
    const profile = asRecord(value);
    const name = optionalString(profile?.name);
    if (!profile || !name) continue;
    const row = list.createEl('li', { cls: 'claudian-session-tool-row' });
    row.createSpan({ cls: 'claudian-session-tool-title', text: name });
    const description = optionalString(profile.description);
    if (description) row.createSpan({ cls: 'claudian-session-tool-note', text: description });
    const unavailable = optionalString(profile.unavailable);
    if (unavailable) addBadge(row, unavailable, 'unavailable');
  }
}

// ============================================
// claudian_create_session and claudian_send_message
// ============================================

export function renderSendMessageContent(container: HTMLElement, tool: ToolSnapshot): void {
  const result = parseSendResult(tool);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  if (!result) {
    renderRawResult(root, tool);
  } else {
    const addField = createFields(root);
    // A send that created its recipient names it as a new session; its first title is a placeholder.
    const createdSession = !getInputText(tool.input, 'sessionId');
    const recipient = addField(t('chat.sessionTools.recipient'));
    createSessionLink(recipient, {
      sessionId: result.sessionId,
      text: createdSession ? t('chat.sessionTools.newSession') : result.title,
      provider: result.provider,
      cls: 'claudian-session-tool-title',
    });
    if (result.at) addField(t('chat.sessionTools.sendAt')).setText(formatRunTime(result.at));
    // A plain send needs no delivery line; steering and interrupting are worth calling out.
    const mode = getInputText(tool.input, 'mode');
    if (mode === 'steer') addField(t('chat.sessionTools.mode')).setText(t('chat.sessionTools.modeSteer'));
    if (mode === 'interrupt') addField(t('chat.sessionTools.mode')).setText(t('chat.sessionTools.modeInterrupt'));
    const profile = getInputText(tool.input, 'profile');
    if (profile) addField(t('chat.sessionTools.profile')).setText(profile);
    const model = getInputText(tool.input, 'model');
    if (model) addField(t('chat.sessionTools.model')).setText(model);
    const reasoning = getInputText(tool.input, 'reasoning');
    if (reasoning) addField(t('chat.sessionTools.reasoning')).setText(reasoning);
  }
  const text = getInputText(tool.input, 'text');
  if (text) {
    root.createDiv({ cls: 'claudian-session-tool-heading', text: t('chat.sessionTools.message') });
    root.createDiv({ cls: 'claudian-session-tool-message', text });
  }
}

// ============================================
// claudian_list_tasks and claudian_manage_task
// ============================================

function formatRunTime(at: string | number): string {
  return new Date(at).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

export function renderListTasksContent(container: HTMLElement, tool: ToolSnapshot): void {
  const tasks = parseResult(tool)?.tasks;
  if (!Array.isArray(tasks)) return renderRawResult(container, tool);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  if (!tasks.length) {
    root.createDiv({ cls: 'claudian-tool-empty', text: t('chat.scheduled.empty') });
    return;
  }
  const list = root.createEl('ul', { cls: 'claudian-session-tool-list' });
  for (const value of tasks) {
    const task = asRecord(value);
    const title = optionalString(task?.title);
    if (!task || !title) continue;
    const row = list.createEl('li', { cls: 'claudian-session-tool-row' });
    row.createSpan({ cls: 'claudian-session-tool-title', text: title });
    const at = optionalString(task.at);
    if (task.state === 'paused') addBadge(row, t('chat.scheduled.paused'), 'paused');
    else if (at) row.createSpan({ cls: 'claudian-session-tool-note', text: formatRunTime(at) });
  }
}

export function renderManageTaskContent(container: HTMLElement, tool: ToolSnapshot): void {
  const task = parseResult(tool);
  const title = optionalString(task?.title);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  if (!task || !title) return renderRawResult(root, tool);
  const addField = createFields(root);
  addField(t('chat.scheduled.taskTitle')).setText(title);
  if (task.state === 'deleted') return;
  const recipient = addField(t('chat.sessionTools.recipient'));
  const sessionId = optionalString(task.sessionId);
  if (sessionId) createSessionLink(recipient, { sessionId, cls: 'claudian-session-tool-title' });
  else recipient.setText(t('chat.sessionTools.newSession'));
  const at = optionalString(task.at);
  if (task.state === 'paused') addField(t('chat.sessionTools.sendAt')).setText(t('chat.scheduled.paused'));
  else if (at) addField(t('chat.sessionTools.sendAt')).setText(formatRunTime(at));
  const days = optionalString(task.repeatDays)?.split(',').filter(isWeekday);
  const repeat = days?.length ? formatRepeatDays(days) : isRepeatMinutes(task.repeatMinutes) ? formatRepeatInterval(task.repeatMinutes) : undefined;
  if (repeat) addField(t('chat.scheduled.repeat')).setText(repeat);
  for (const key of ['profile', 'model', 'reasoning'] as const) {
    const value = optionalString(task[key]);
    if (value) addField(t(`chat.sessionTools.${key}`)).setText(value);
  }
  const permissionMode = optionalString(task.permissionMode);
  if (permissionMode) addField(t('chat.permissionMode.label')).setText(permissionMode);
  const text = optionalString(task.text);
  if (!text) return;
  root.createDiv({ cls: 'claudian-session-tool-heading', text: t('chat.sessionTools.message') });
  root.createDiv({ cls: 'claudian-session-tool-message', text });
}

// ============================================
// claudian_inbox
// ============================================

export function renderInboxContent(container: HTMLElement, tool: ToolSnapshot): void {
  const result = parseResult(tool);
  if (!result) return renderRawResult(container, tool);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  if (Array.isArray(result.threads)) {
    if (!result.threads.length) {
      root.createDiv({ cls: 'claudian-tool-empty', text: t('common.none') });
      return;
    }
    const list = root.createEl('ul', { cls: 'claudian-session-tool-list' });
    for (const value of result.threads) {
      const thread = asRecord(value);
      const subject = optionalString(thread?.subject);
      if (!thread || !subject) continue;
      const row = list.createEl('li', { cls: 'claudian-session-tool-row' });
      row.createSpan({ cls: 'claudian-session-tool-title', text: subject });
      if (typeof thread.lastMessageAt === 'number') {
        row.createSpan({ cls: 'claudian-session-tool-note', text: formatRunTime(thread.lastMessageAt) });
      }
    }
    return;
  }
  const subject = optionalString(result.subject) ?? optionalString(getInputText(tool.input, 'subject'));
  if (subject) createFields(root)(t('chat.inbox.subject')).setText(subject);
  // Mail holds the whole exchange, so a thread that was read shows its latest message only.
  const text = Array.isArray(result.messages) ? optionalString(asRecord(result.messages.at(-1))?.text) : getInputText(tool.input, 'text');
  if (!text) return;
  root.createDiv({ cls: 'claudian-session-tool-heading', text: t('chat.sessionTools.message') });
  root.createDiv({ cls: 'claudian-session-tool-message', text });
}

// ============================================
// claudian_read_session
// ============================================

function parseTurn(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function renderReadSessionContent(container: HTMLElement, tool: ToolSnapshot): void {
  const result = parseResult(tool);
  const root = container.createDiv({ cls: 'claudian-session-tool' });
  const sessionId = optionalString(result?.sessionId) ?? getInputText(tool.input, 'sessionId');
  if (tool.result && !result) {
    renderRawResult(root, tool);
    return;
  }
  if (!sessionId) return;
  const addField = createFields(root);
  // Without a result yet, the link resolves the session's current title.
  createSessionLink(addField(t('chat.sessionTools.session')), {
    sessionId,
    text: optionalString(result?.title),
    provider: optionalString(result?.provider),
    cls: 'claudian-session-tool-title',
  });
  const from = parseTurn(result?.fromTurn);
  const to = parseTurn(result?.toTurn);
  const total = parseTurn(result?.totalTurns);
  if (from === undefined || to === undefined || total === undefined) return;
  // The transcript itself is for the agent; the user can open the session to read it.
  addField(t('chat.sessionTools.turns')).setText(to === 0
    ? t('chat.sessionTools.noTurns')
    : t('chat.sessionTools.turnRange', { from, to, total }));
}
