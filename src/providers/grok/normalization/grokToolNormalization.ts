import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { diffFromStructuredPatch } from '@/core/tools/toolDiff';
import { isSessionTool, type SessionToolName } from '@/core/tools/toolNames';
import { type ACPToolRawNameProvenance, ACPToolStreamAdapter } from '@/providers/acp/ACPToolStreamAdapter';
import { stringifyUnknown } from '@/utils/stringify';

import { extractResolvedAnswersFromResultText } from '../../../core/tools/toolInput';
import {
  TOOL_APPLY_PATCH,
  TOOL_ASK_USER_QUESTION,
  TOOL_BASH,
  TOOL_BASH_OUTPUT,
  TOOL_DELETE,
  TOOL_EDIT,
  TOOL_EDIT_IMAGE,
  TOOL_ENTER_PLAN_MODE,
  TOOL_EXIT_PLAN_MODE,
  TOOL_GENERATE_IMAGE,
  TOOL_GENERATE_VIDEO,
  TOOL_GREP,
  TOOL_KILL_SHELL,
  TOOL_LS,
  TOOL_NOTEBOOK_EDIT,
  TOOL_READ,
  TOOL_SKILL,
  TOOL_TODO_WRITE,
  TOOL_TOOL_SEARCH,
  TOOL_WEB_FETCH,
  TOOL_WEB_SEARCH,
  TOOL_WORKFLOW,
  TOOL_WRITE,
} from '../../../core/tools/toolNames';
import { normalizeToolResultDetails } from '../../../core/tools/toolResultDetails';
import type {
  AskUserAnswers,
  ToolResultDetails,
  ToolResultImage,
  WebSearchResultItem,
} from '../../../core/types';
import type { StructuredPatchHunk } from '../../../core/types/diff';
import { GROK_SUBAGENT_LIFECYCLE_TOOL_NAMES } from './grokLifecycleToolNames';

const GROK_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  apply_patch: TOOL_APPLY_PATCH,
  ask_user_question: TOOL_ASK_USER_QUESTION,
  delete: TOOL_DELETE,
  edit_notebook: TOOL_NOTEBOOK_EDIT,
  enter_plan_mode: TOOL_ENTER_PLAN_MODE,
  exit_plan_mode: TOOL_EXIT_PLAN_MODE,
  get_terminal_command_output: TOOL_BASH_OUTPUT,
  // Grok Build unified's directory listing ("List Files"), with `list_dir`'s input and output.
  glob: TOOL_LS,
  grep: TOOL_GREP,
  hashline_edit: TOOL_EDIT,
  hashline_grep: TOOL_GREP,
  hashline_read: TOOL_READ,
  image_edit: TOOL_EDIT_IMAGE,
  image_gen: TOOL_GENERATE_IMAGE,
  image_to_video: TOOL_GENERATE_VIDEO,
  kill_terminal_command: TOOL_KILL_SHELL,
  list_dir: TOOL_LS,
  read_file: TOOL_READ,
  reference_to_video: TOOL_GENERATE_VIDEO,
  run_terminal_command: TOOL_BASH,
  search_replace: TOOL_EDIT,
  search_tool: TOOL_TOOL_SEARCH,
  skill: TOOL_SKILL,
  todo_write: TOOL_TODO_WRITE,
  web_fetch: TOOL_WEB_FETCH,
  web_search: TOOL_WEB_SEARCH,
  workflow: TOOL_WORKFLOW,
  write: TOOL_WRITE,
  write_file: TOOL_WRITE,
};

export interface GrokNormalizedToolCall {
  input: Record<string, unknown>;
  name: string;
  output: string;
  rawInput: unknown;
  rawName: string;
  rawOutput: unknown;
}

export interface GrokToolProviderPayload {
  rawInput?: unknown;
  rawName: string;
  rawOutput?: unknown;
}

export interface GrokRawToolNameResolution {
  provenance: ACPToolRawNameProvenance;
  rawName: string;
}

export function normalizeGrokToolName(rawName: string, rawInput?: unknown, rawOutput?: unknown): string {
  const sessionTool = resolveSessionToolName(rawName, rawInput, rawOutput);
  if (sessionTool) return sessionTool;
  const normalized = rawName.trim();
  const lookup = normalized.toLowerCase();
  // Background shells share the task-output tool with subagents; only proven shell results leave the lifecycle.
  if (lookup === 'get_command_or_subagent_output' && readShellTaskResults(rawOutput)) {
    return TOOL_BASH_OUTPUT;
  }
  if (GROK_SUBAGENT_LIFECYCLE_TOOL_NAMES.has(lookup)) {
    return normalized || 'tool';
  }
  // `use_tool` dispatches to an MCP catalog key (`server__tool`); present the MCP tool itself.
  if (lookup === 'use_tool' && isRecord(rawInput) && typeof rawInput.tool_name === 'string' && rawInput.tool_name.trim()) {
    return `mcp__${rawInput.tool_name.trim()}`;
  }
  // Own entries only: prototype keys (e.g. constructor) stay unknown names.
  return Object.hasOwn(GROK_TOOL_NAME_MAP, lookup) ? GROK_TOOL_NAME_MAP[lookup] : (normalized || 'tool');
}

function resolveSessionToolName(rawName: string, rawInput?: unknown, rawOutput?: unknown): SessionToolName | undefined {
  const key = isRecord(rawInput) && typeof rawInput.tool_name === 'string' ? rawInput.tool_name.trim() : rawName.trim();
  const prefix = `${SESSION_TOOL_MCP_SERVER_NAME}__`;
  const name = key.startsWith(prefix) ? key.slice(prefix.length) : undefined;
  if (name && isSessionTool(name)) return name;
  if (isRecord(rawOutput) && rawOutput.type === 'MCP'
    && rawOutput.server_name === SESSION_TOOL_MCP_SERVER_NAME
    && typeof rawOutput.tool_name === 'string' && isSessionTool(rawOutput.tool_name)) {
    return rawOutput.tool_name;
  }
  return undefined;
}

export function resolveGrokRawToolName(
  currentRawName: GrokRawToolNameResolution | undefined,
  update: { _meta?: unknown; kind?: string | null; title?: string | null },
): GrokRawToolNameResolution {
  const title = update.title?.trim();
  const normalizedTitle = title?.toLowerCase();
  if (currentRawName?.provenance === 'title') {
    return currentRawName;
  }
  // Grok Build unified names its own tools in their metadata; a call a load replays has a label as its title.
  const nativeName = readGrokBuildToolName(update._meta);
  if (nativeName) {
    return { provenance: 'title', rawName: nativeName };
  }
  if (
    normalizedTitle
    && (
      Object.hasOwn(GROK_TOOL_NAME_MAP, normalizedTitle)
      || GROK_SUBAGENT_LIFECYCLE_TOOL_NAMES.has(normalizedTitle)
    )
  ) {
    return { provenance: 'title', rawName: normalizedTitle };
  }
  if (title) {
    return { provenance: 'title', rawName: title };
  }
  if (currentRawName) {
    return currentRawName;
  }
  const kind = update.kind?.trim();
  if (kind) {
    return { provenance: 'kind', rawName: kind };
  }
  return { provenance: 'fallback', rawName: 'tool' };
}

function readGrokBuildToolName(meta: unknown): string | undefined {
  const tool = isRecord(meta) ? meta['x.ai/tool'] : undefined;
  if (!isRecord(tool) || tool.namespace !== 'grok_build' || typeof tool.name !== 'string') return undefined;
  return tool.name.trim().toLowerCase() || undefined;
}

export function normalizeGrokToolCall(value: {
  kind?: string | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  title?: string | null;
}, currentRawName?: GrokRawToolNameResolution): GrokNormalizedToolCall {
  const rawName = resolveGrokRawToolName(currentRawName, value).rawName;
  return {
    input: normalizeGrokToolInput(rawName, value.rawInput, value.rawOutput),
    name: normalizeGrokToolName(rawName, value.rawInput, value.rawOutput),
    output: formatToolOutput(value.rawOutput),
    rawInput: value.rawInput,
    rawName,
    rawOutput: value.rawOutput,
  };
}

export function buildGrokToolProviderPayload(value: {
  rawInput?: unknown;
  rawName: string;
  rawOutput?: unknown;
}): GrokToolProviderPayload {
  return {
    ...(value.rawInput !== undefined ? { rawInput: value.rawInput } : {}),
    rawName: value.rawName,
    ...(value.rawOutput !== undefined ? { rawOutput: value.rawOutput } : {}),
  };
}

/** Decodes a native Grok result into the neutral result fields. */
export function normalizeGrokToolResultDetails(
  rawName: string,
  input: Record<string, unknown>,
  rawOutput: unknown,
): ToolResultDetails | undefined {
  const resolvedAnswers = normalizeGrokQuestionAnswers(rawName, input, rawOutput);
  const output = isRecord(rawOutput) ? rawOutput : null;
  const edits = output?.type === 'SearchReplace' && isRecord(output.EditsApplied)
    ? output.EditsApplied
    : null;
  const structuredPatch = edits ? buildEditPatch(edits) : undefined;
  const diff = structuredPatch && typeof edits?.absolute_path === 'string'
    ? diffFromStructuredPatch(structuredPatch, edits.absolute_path)
    : undefined;
  const webSearch = output?.type === 'WebSearch' ? output : null;
  const webSearchResults = webSearch ? buildCitationResults(webSearch.citations) : undefined;
  const webSearchSummary = webSearch && typeof webSearch.content === 'string' && webSearch.content.trim()
    ? webSearch.content
    : undefined;
  const resultImages = output ? readResultImages(output) : undefined;
  return normalizeToolResultDetails({
    ...(resolvedAnswers ? { resolvedAnswers } : {}),
    ...(output?.type === 'ReadFile' && isRecord(output.FileContent) ? { resultFormat: 'plain' } : {}),
    ...(diff ? { diff } : {}),
    ...(webSearchResults ? { webSearchResults } : {}),
    ...(webSearchResults && webSearchSummary ? { webSearchSummary } : {}),
    ...(resultImages ? { resultImages } : {}),
  });
}

interface GrokToolUpdateFields {
  content?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  status?: unknown;
}

/**
 * Projects a native Grok tool update onto ACP presentation content and status.
 * Raw input/output stay untouched so provider payloads remain lossless.
 */
export function normalizeGrokToolUpdate<T extends GrokToolUpdateFields>(update: T): T {
  const output = isRecord(update.rawOutput) ? update.rawOutput : null;
  if (!output) {
    // Before execution Grok echoes the command description as content; it is not output.
    if (isRecord(update.rawInput) && update.rawInput.variant === 'Bash' && update.status == null) {
      const { content: _description, ...rest } = update;
      return rest as T;
    }
    return update;
  }

  switch (output.type) {
    case 'Bash':
      return normalizeTerminalUpdate(update, output);
    case 'GrepSearch': {
      // Grok Build unified fills `file_matches` only in content mode; other modes report ripgrep's own lines.
      const matches = formatGrepMatches(output.file_matches) ?? readByteText(output.stdout)?.replace(/\n$/, '');
      return matches !== undefined ? withText(update, matches) : update;
    }
    case 'ListDir':
      return isRecord(output.Content) && typeof output.Content.content === 'string'
        ? withText(update, output.Content.content)
        : withFallbackText(update, output);
    case 'Todo':
      return isRecord(output.TodosUpdated) && typeof output.TodosUpdated.summary_for_prompt === 'string'
        && !hasTextContent(update)
        ? withText(update, output.TodosUpdated.summary_for_prompt)
        : withFallbackText(update, output);
    case 'WebSearch':
      return typeof output.content === 'string' && !hasTextContent(update)
        ? withText(update, output.content)
        : update;
    case 'MCP':
      return normalizeMCPUpdate(update, output);
    case 'ReadFile':
      return isRecord(output.FileContent)
        ? mapContentText(update, stripGrokReadGutters)
        : withFallbackText(update, output);
    case 'ImageGen':
    case 'ImageEdit':
      return typeof output.path === 'string' ? withText(update, output.path) : update;
    case 'TaskOutput': {
      const shells = readShellTaskResults(output);
      return shells ? withText(update, shells.map(result => formatShellTaskResult(result, shells.length > 1)).join('\n\n')) : update;
    }
    case 'KillTask':
      return isRecord(output.Result) && typeof output.Result.message === 'string' && !hasTextContent(update)
        ? withText(update, output.Result.message)
        : update;
    case 'SearchTool': {
      const tools = typeof output.content === 'string' ? formatToolCatalog(output.content) : null;
      if (tools) return withText(update, tools);
      // A search that found nothing reports its query back, which is no result.
      return output.result_count === 0 ? withText(update, '') : update;
    }
    case 'SearchReplace': {
      // An edit shows its diff; a delete reports only what Grok tells the model.
      const edits = isRecord(output.EditsApplied) ? output.EditsApplied : null;
      return !Array.isArray(update.content) || update.content.length === 0
        ? typeof edits?.tool_output_for_prompt === 'string'
          ? withText(update, edits.tool_output_for_prompt)
          : withFallbackText(update, output)
        : update;
    }
    case 'Workflow':
      return typeof output.message === 'string' && !hasTextContent(update)
        ? withText(update, output.message)
        : withFallbackText(update, output);
    default:
      return withFallbackText(update, output);
  }
}

/** Grok reports nonzero exits, timeouts, and signals as completed calls. */
function normalizeTerminalUpdate<T extends GrokToolUpdateFields>(
  update: T,
  output: Record<string, unknown>,
): T {
  const presented = mapContentText(update, text => collapseCarriageReturns(stripAnsi(text)));
  // Progress output rewrites the current line, so only completed lines are stable enough to stream.
  if (update.status !== 'completed') {
    // Grok Build unified may report a running command's output only in `rawOutput`.
    const streamed = readContentText(presented)
      ?? (typeof output.output_for_prompt === 'string' ? collapseCarriageReturns(stripAnsi(output.output_for_prompt)) : undefined);
    return streamed === undefined || update.status === 'failed'
      ? presented
      : withText(presented, streamed.slice(0, streamed.lastIndexOf('\n') + 1));
  }

  const text = (readContentText(presented) ?? '').replace(/\n+$/, '');
  const failure = typeof output.exit_code === 'number' && output.exit_code !== 0
    ? `exit: ${output.exit_code}`
    : output.timed_out === true
      ? 'timed out'
      : typeof output.signal === 'string' && output.signal
        ? `signal: ${output.signal}`
        : null;
  if (!failure) return withText(presented, text);
  return { ...withText(presented, text ? `${failure}\n${text}` : failure), status: 'failed' };
}

/** MCP results arrive as `{ OkayOutput | Error: text }`; `is_error` marks server-reported failures. */
function normalizeMCPUpdate<T extends GrokToolUpdateFields>(update: T, output: Record<string, unknown>): T {
  const result = isRecord(output.output) ? output.output : null;
  const text = result && typeof result.OkayOutput === 'string'
    ? result.OkayOutput
    : result && typeof result.Error === 'string' ? result.Error : undefined;
  const presented = text !== undefined && !hasTextContent(update)
    ? withText(update, splitDataImages(text).text)
    : update;
  return output.is_error === true && update.status === 'completed'
    ? { ...presented, status: 'failed' }
    : presented;
}

const DATA_IMAGE_LINE = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)$/;

/** Grok inlines MCP image blocks as `data:` URI lines inside the text result. */
function splitDataImages(text: string): { images: ToolResultImage[]; text: string } {
  const images: ToolResultImage[] = [];
  const lines = text.split('\n').filter((line) => {
    const match = line.trim().match(DATA_IMAGE_LINE);
    if (match) images.push({ kind: 'data', mediaType: match[1], data: match[2] });
    return !match;
  });
  return { images, text: images.length > 0 ? lines.join('\n') : text };
}

function readResultImages(output: Record<string, unknown>): ToolResultImage[] | undefined {
  if ((output.type === 'ImageGen' || output.type === 'ImageEdit') && typeof output.path === 'string') {
    return [{ kind: 'file', path: output.path, ...(typeof output.filename === 'string' ? { alt: output.filename } : {}) }];
  }
  if (output.type === 'MCP' && isRecord(output.output) && typeof output.output.OkayOutput === 'string') {
    const { images } = splitDataImages(output.output.OkayOutput);
    return images.length > 0 ? images : undefined;
  }
  return undefined;
}

interface GrokShellTaskResult {
  command: string;
  task_id?: unknown;
  exit_code?: unknown;
  output?: unknown;
}

/** Task results that name a command are background shells; subagent results do not. */
function readShellTaskResults(rawOutput: unknown): GrokShellTaskResult[] | null {
  if (!isRecord(rawOutput) || rawOutput.type !== 'TaskOutput') return null;
  const results = Array.isArray(rawOutput.Result) ? rawOutput.Result : [rawOutput.Result];
  const shells = results.filter((result): result is GrokShellTaskResult => (
    isRecord(result) && typeof result.command === 'string'
  ));
  return shells.length > 0 && shells.length === results.length ? shells : null;
}

function formatShellTaskResult(result: GrokShellTaskResult, includeLabel: boolean): string {
  const output = typeof result.output === 'string' ? result.output.replace(/\n+$/, '') : '';
  const exit = typeof result.exit_code === 'number' && result.exit_code !== 0 ? `exit: ${result.exit_code}` : '';
  const taskId = typeof result.task_id === 'string' && result.task_id ? ` (${result.task_id})` : '';
  const label = includeLabel ? `$ ${result.command}${taskId}` : '';
  return [label, exit, output].filter(Boolean).join('\n');
}

/**
 * Grok anchors line 1 and every tenth line as `N→`; other lines are verbatim file text.
 * Remove only native anchors; the remaining text is presented verbatim.
 */
function stripGrokReadGutters(text: string): string {
  const lines = text.split('\n');
  const first = lines[0].match(/^(\d+)→/);
  if (!first) return text;
  const start = Number(first[1]);
  return lines.map((line, index) => {
    const anchor = `${start + index}→`;
    const isNativeAnchor = (index === 0 || (start + index) % 10 === 0) && line.startsWith(anchor);
    return isNativeAnchor ? line.slice(anchor.length) : line;
  }).join('\n');
}

/** Lists `search_tool` catalog hits as `key — first description line`. */
function formatToolCatalog(content: string): string | null {
  let catalog: unknown;
  try {
    catalog = JSON.parse(content);
  } catch {
    return null;
  }
  const servers = isRecord(catalog) && Array.isArray(catalog.results) ? catalog.results.filter(isRecord) : [];
  const lines = servers.flatMap(server => (Array.isArray(server.tools) ? server.tools.filter(isRecord) : []))
    .flatMap((tool) => {
      if (typeof tool.tool_name !== 'string') return [];
      const description = typeof tool.description === 'string' ? tool.description.split('\n')[0].trim() : '';
      return [description ? `${tool.tool_name} — ${description}` : tool.tool_name];
    });
  return lines.length > 0 ? lines.join('\n') : null;
}

/** Exposes an inline workflow's Rhai source and `meta` name to the shared script view. */
function normalizeWorkflowInput(input: Record<string, unknown>): Record<string, unknown> {
  const source = isRecord(input.source) ? input.source : null;
  if (!source || source.type !== 'script' || typeof source.script !== 'string') return input;
  const name = source.script.match(/\bmeta\s*=\s*#\{[^}]*?\bname\s*:\s*"([^"]+)"/)?.[1];
  return {
    ...input,
    code: source.script,
    language: 'Rhai',
    ...(name && input.title === undefined ? { title: name } : {}),
  };
}

function hasTextContent(update: GrokToolUpdateFields): boolean {
  return readContentText(update) !== undefined;
}

function readContentText(update: GrokToolUpdateFields): string | undefined {
  if (!Array.isArray(update.content)) return undefined;
  const texts = update.content.flatMap((entry: unknown) => {
    if (!isRecord(entry) || entry.type !== 'content' || !isRecord(entry.content)) return [];
    return entry.content.type === 'text' && typeof entry.content.text === 'string' ? [entry.content.text] : [];
  });
  return texts.length > 0 ? texts.join('') : undefined;
}

function mapContentText<T extends GrokToolUpdateFields>(update: T, map: (text: string) => string): T {
  if (!Array.isArray(update.content)) return update;
  return {
    ...update,
    content: update.content.map((entry: unknown) => (
      isRecord(entry) && entry.type === 'content' && isRecord(entry.content)
        && entry.content.type === 'text' && typeof entry.content.text === 'string'
        ? { ...entry, content: { ...entry.content, text: map(entry.content.text) } }
        : entry
    )),
  };
}

/** Replaces text content while keeping native non-text entries such as diffs. */
function withText<T extends GrokToolUpdateFields>(update: T, text: string): T {
  const retained: unknown[] = Array.isArray(update.content)
    ? (update.content as unknown[]).filter(entry => !isRecord(entry) || entry.type !== 'content')
    : [];
  return {
    ...update,
    content: [...retained, { type: 'content', content: { type: 'text', text } }],
  };
}

/** Failed variants such as `{ type: 'ListDir', NotFound: '...' }` carry their message only in raw output. */
function withFallbackText<T extends GrokToolUpdateFields>(update: T, output: Record<string, unknown>): T {
  if (update.status !== 'failed' || hasTextContent(update)) return update;
  const variants = Object.entries(output).filter(([key]) => key !== 'type');
  const message = variants.length === 1 ? variants[0][1] : undefined;
  return typeof message === 'string' && message.trim() ? withText(update, message) : update;
}

function formatGrepMatches(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const lines = value.filter(isRecord).flatMap((file) => {
    if (typeof file.path !== 'string') return [];
    const filePath = file.path.replace(/\/(?:\.\/)+/g, '/');
    const matches = Array.isArray(file.matches) ? file.matches.filter(isRecord) : [];
    if (matches.length === 0) return [filePath];
    return matches.map(match => (
      typeof match.line_number === 'number' && typeof match.content === 'string'
        ? `${filePath}:${match.line_number}:${match.content}`
        : filePath
    ));
  });
  return lines.length > 0 ? lines.join('\n') : null;
}

/** UTF-8 text Grok sends as an array of bytes; undefined for anything else. */
function readByteText(value: unknown): string | undefined {
  if (!Array.isArray(value) || !value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return undefined;
  return new TextDecoder().decode(new Uint8Array(value as number[]));
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- ANSI escape sequences begin with the ESC control character.
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

/** Keeps what a terminal would show when progress output rewrites a line with `\r`. */
function collapseCarriageReturns(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').map((line) => {
    const segments = line.split('\r').filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : '';
  }).join('\n');
}

/** Builds one hunk per native edit detail; context is kept only when hunks cannot overlap. */
function buildEditPatch(edits: Record<string, unknown>): StructuredPatchHunk[] | undefined {
  const details = isRecord(edits.edits) && Array.isArray(edits.edits.details)
    ? edits.edits.details.filter(isRecord)
    : [];
  const hunks = details.flatMap((detail): StructuredPatchHunk[] => {
    const { new_line: newLine, new_string: newString, old_line: oldLine, old_string: oldString } = detail;
    if (
      typeof oldString !== 'string' || typeof newString !== 'string'
      || typeof oldLine !== 'number' || typeof newLine !== 'number'
    ) {
      return [];
    }
    const prefix = typeof detail.line_prefix === 'string' ? detail.line_prefix : '';
    const withContext = details.length === 1;
    const before = withContext ? splitPatchLines(detail.context_before) : [];
    const after = withContext ? splitPatchLines(detail.context_after) : [];
    const removed = splitPatchLines(prefix + oldString);
    const added = splitPatchLines(prefix + newString);
    return [{
      lines: [
        ...before.map(line => ` ${line}`),
        ...removed.map(line => `-${line}`),
        ...added.map(line => `+${line}`),
        ...after.map(line => ` ${line}`),
      ],
      newLines: before.length + added.length + after.length,
      newStart: newLine - before.length,
      oldLines: before.length + removed.length + after.length,
      oldStart: oldLine - before.length,
    }];
  });
  return hunks.length === details.length && hunks.length > 0 ? hunks : undefined;
}

function splitPatchLines(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') return [];
  const lines = value.split('\n');
  if (value.endsWith('\n')) lines.pop();
  return lines;
}

function buildCitationResults(value: unknown): WebSearchResultItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const urls = [...new Set(value.filter((url): url is string => typeof url === 'string' && /^https?:\/\//.test(url)))];
  return urls.length > 0 ? urls.map(url => ({ title: url, url })) : undefined;
}

/**
 * Native structured answers (`picked` labels plus the `typed` "Other" text). The message reports a
 * typed answer only as "Other" with trailing notes, so it is the fallback for results without them.
 */
function readStructuredQuestionAnswers(value: unknown): AskUserAnswers | undefined {
  if (!Array.isArray(value)) return undefined;
  const answers: AskUserAnswers = {};
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.question !== 'string' || !Array.isArray(entry.picked)) continue;
    const values = [
      ...entry.picked.filter((label): label is string => typeof label === 'string' && label !== ''),
      ...(typeof entry.typed === 'string' && entry.typed ? [entry.typed] : []),
    ];
    if (values.length === 0) continue;
    Object.defineProperty(answers, entry.question, {
      value: entry.multiSelect === true ? values : values.join(', '),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.keys(answers).length > 0 ? answers : undefined;
}

const ANSWER_MESSAGE_PREFIX = 'User has answered your questions: ';
const ANSWER_MESSAGE_SUFFIX = '. You can now continue with the user\'s answers in mind.';
const ANSWER_NOTES_MARKER = ' user notes: ';
const ENTRY_SEPARATOR = ', ';

/**
 * Grok's accepted-answer message: `"<question>"="<labels>"` entries joined by `, `, each optionally
 * followed by ` selected preview:\n<preview>` and ` user notes: <typed text>`. A typed-only answer
 * reads `"Other"` with the typed text in its notes. Unquoted notes are delimited by the next entry.
 */
function parseGrokAnswerMessage(message: string): AskUserAnswers | undefined {
  if (!message.startsWith(ANSWER_MESSAGE_PREFIX)) return undefined;
  const body = message.slice(ANSWER_MESSAGE_PREFIX.length, message.endsWith(ANSWER_MESSAGE_SUFFIX) ? -ANSWER_MESSAGE_SUFFIX.length : undefined);
  const entries = [...body.matchAll(/"([^"]+)"="([^"]*)"/g)];
  const answers: AskUserAnswers = {};
  entries.forEach((entry, index) => {
    const next = entries[index + 1];
    // Entries are joined by the separator, so an entry's trailing text ends just before it.
    const trailing = body.slice(entry.index + entry[0].length, next ? next.index - ENTRY_SEPARATOR.length : undefined);
    const notesAt = trailing.indexOf(ANSWER_NOTES_MARKER);
    const notes = notesAt < 0 ? '' : trailing.slice(notesAt + ANSWER_NOTES_MARKER.length).trim();
    const labels = entry[2];
    const value = !notes ? labels : labels === 'Other' ? notes : `${labels}, ${notes}`;
    Object.defineProperty(answers, entry[1], { value, enumerable: true, writable: true, configurable: true });
  });
  return entries.length > 0 ? answers : undefined;
}

function normalizeGrokQuestionAnswers(
  rawName: string,
  input: Record<string, unknown>,
  rawOutput: unknown,
): AskUserAnswers | undefined {
  if (normalizeGrokToolName(rawName) !== TOOL_ASK_USER_QUESTION || !isRecord(rawOutput)) {
    return undefined;
  }
  const userAnswered = isRecord(rawOutput.UserAnswered)
    ? rawOutput.UserAnswered
    : isRecord(rawOutput.userAnswered)
      ? rawOutput.userAnswered
      : null;
  const structured = readStructuredQuestionAnswers(userAnswered?.answers);
  if (structured) return structured;
  const message = userAnswered && typeof userAnswered.message === 'string'
    ? userAnswered.message.trim()
    : '';
  if (!message) return undefined;

  const questions = Array.isArray(input.questions)
    ? input.questions.filter(isRecord)
    : [];
  const parsed = parseGrokAnswerMessage(message) ?? extractResolvedAnswersFromResultText(message);
  if (parsed && questions.length !== 1) return parsed;
  if (questions.length !== 1) {
    return undefined;
  }

  const question = questions[0];
  const questionText = typeof question.question === 'string' ? question.question : '';
  if (!questionText) return undefined;
  const questionId = typeof question.id === 'string' ? question.id : '';
  if (parsed && (Object.hasOwn(parsed, questionText) || (questionId && Object.hasOwn(parsed, questionId)))) {
    return parsed;
  }
  const answers: AskUserAnswers = { [questionText]: message };
  if (questionId) {
    Object.defineProperty(answers, questionId, {
      value: message,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return answers;
}

export function normalizeGrokToolInput(rawName: string, value: unknown, rawOutput?: unknown): Record<string, unknown> {
  const input = isRecord(value)
    ? value
    : value === undefined ? {} : { value };

  if (resolveSessionToolName(rawName, value, rawOutput) && isRecord(input.tool_input)) {
    return input.tool_input;
  }

  switch (rawName.trim().toLowerCase()) {
    case 'get_command_or_subagent_output': {
      const shells = readShellTaskResults(rawOutput);
      return shells?.length === 1 && input.command === undefined ? { ...input, command: shells[0].command } : input;
    }
    case 'hashline_read':
    case 'read_file':
      return addInputAlias(input, 'file_path', ['target_file', 'path']);
    case 'glob':
    case 'list_dir':
      return addInputAlias(input, 'path', ['target_directory']);
    case 'skill':
      return addInputAlias(input, 'skill', ['name']);
    case 'spawn_subagent':
    case 'task':
      return addInputAlias(input, 'run_in_background', ['background']);
    case 'todo_write':
      return normalizeTodoInput(input);
    case 'use_tool':
      return isRecord(input.tool_input) ? input.tool_input : {};
    case 'workflow':
      return normalizeWorkflowInput(input);
    default:
      return input;
  }
}

function addInputAlias(
  input: Record<string, unknown>,
  targetKey: string,
  sourceKeys: readonly string[],
): Record<string, unknown> {
  if (input[targetKey] !== undefined) return input;
  for (const sourceKey of sourceKeys) {
    if (input[sourceKey] !== undefined) {
      return { ...input, [targetKey]: input[sourceKey] };
    }
  }
  return input;
}

function normalizeTodoInput(input: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(input.todos)) return input;

  let changed = false;
  const rawTodos: unknown[] = input.todos;
  const todos = rawTodos.map((todo) => {
    if (!isRecord(todo) || typeof todo.content !== 'string' || todo.activeForm !== undefined) {
      return todo;
    }
    changed = true;
    return { ...todo, activeForm: todo.content };
  });
  return changed ? { ...input, todos } : input;
}

function formatToolOutput(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  return stringifyUnknown(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Grok's tool normalization, for one stream of tool calls. */
export function createGrokToolStreamAdapter(): ACPToolStreamAdapter {
  return new ACPToolStreamAdapter({
    normalizeToolInput(rawName, input, rawOutput) {
      return normalizeGrokToolInput(rawName ?? 'tool', input, rawOutput);
    },
    normalizeToolName(rawName, rawInput, rawOutput) {
      return normalizeGrokToolName(rawName ?? 'tool', rawInput, rawOutput);
    },
    normalizeToolResultDetails(rawName, input, rawOutput) {
      return normalizeGrokToolResultDetails(rawName ?? 'tool', input, rawOutput);
    },
    buildToolProviderPayload(rawName, rawInput, rawOutput) {
      return buildGrokToolProviderPayload({ rawInput, rawName: rawName ?? 'tool', rawOutput });
    },
    resolveRawToolName(currentRawName, update) {
      return resolveGrokRawToolName(currentRawName, update);
    },
  });
}
