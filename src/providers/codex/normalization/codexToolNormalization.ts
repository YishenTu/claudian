import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { isSessionTool } from '@/core/tools/toolNames';
import { extractToolResultContent } from '@/core/tools/toolResultContent';
import type { ToolProviderPayload } from '@/core/types';
import { stringifyToolValue, stringifyUnknown } from '@/utils/stringify';

import { isCodexEncryptedMessage } from './codexSubagentNormalization';

/**
 * Shared Codex tool normalization layer.
 *
 * Used by both live execution normalization and CodexHistoryStore (history reload)
 * to ensure tool identity parity between live and restored conversations.
 */

// ---------------------------------------------------------------------------
// Tool name normalization
// ---------------------------------------------------------------------------

const TOOL_NAME_MAP: Record<string, string> = {
  command_execution: 'Bash',
  shell_command: 'Bash',
  shell: 'Bash',
  exec_command: 'Bash',
  update_plan: 'TodoWrite',
  request_user_input: 'AskUserQuestion',
  request_user_input_async: 'AskUserQuestion',
  web__run: 'WebSearch',
  view_image: 'Read',
  web_search: 'WebSearch',
  web_search_call: 'WebSearch',
  file_change: 'apply_patch',
};

/** Native Codex tools that should NOT be remapped. */
const NATIVE_TOOLS = new Set([
  'apply_patch',
  'write_stdin',
  'spawn_agent',
  'send_input',
  'wait',
  'wait_agent',
  'resume_agent',
  'close_agent',
]);

/** Codex context-management tools: model bookkeeping with opaque payloads, not user-visible work. */
const INTERNAL_TOOL_NAMESPACES = new Set(['history', 'notes']);
const INTERNAL_TOOL_NAMES = new Set(['new_context', 'get_context_remaining']);

export function isCodexInternalToolCall(rawName: string | undefined, namespace?: unknown): boolean {
  if (typeof namespace === 'string' && namespace) return INTERNAL_TOOL_NAMESPACES.has(namespace);
  return INTERNAL_TOOL_NAMES.has(rawName ?? '');
}

/** Session tools are MCP tools; threads that predate the MCP server call them as `claudian_sessions` dynamic tools. */
const SESSION_TOOL_PREFIX = new RegExp(`^(?:mcp__)?${SESSION_TOOL_MCP_SERVER_NAME}__`);

export function normalizeCodexToolName(rawName: string | undefined): string {
  if (!rawName) return 'tool';
  const sessionName = rawName.replace(SESSION_TOOL_PREFIX, '');
  if (isSessionTool(sessionName)) return sessionName;
  if (NATIVE_TOOLS.has(rawName)) return rawName;
  // Own entries only: prototype keys (e.g. constructor) stay unknown names verbatim.
  return Object.hasOwn(TOOL_NAME_MAP, rawName) ? TOOL_NAME_MAP[rawName] : rawName;
}

function sessionToolPayload(rawName: string | undefined): Pick<NormalizedCodexToolCall, 'providerPayload'> {
  return isSessionTool(normalizeCodexToolName(rawName)) ? { providerPayload: { rawName } } : {};
}

export interface NormalizedCodexToolCall {
  providerPayload?: ToolProviderPayload;
  name: string;
  input: Record<string, unknown>;
}

export interface DecodedCodexExecEnvelopeCall extends NormalizedCodexToolCall {
  rawName: string;
  rawInput: Record<string, unknown>;
}

export function normalizeCodexToolCall(
  rawName: string | undefined,
  rawInput: Record<string, unknown>,
): NormalizedCodexToolCall {
  const nestedCalls = rawName === 'exec' ? decodeCodexExecEnvelope(rawInput) : null;
  if (nestedCalls?.length === 1) {
    return nestedCalls[0];
  }

  return {
    name: normalizeCodexToolName(rawName),
    input: normalizeCodexToolInput(rawName, rawInput),
    ...sessionToolPayload(rawName),
  };
}

export function decodeCodexExecEnvelope(
  input: Record<string, unknown>,
): NormalizedCodexToolCall[] | null {
  return decodeCodexExecEnvelopeCalls(input)?.map(({ name, input: normalizedInput, providerPayload }) => ({
    name,
    input: normalizedInput,
    ...(providerPayload ? { providerPayload } : {}),
  })) ?? null;
}

export function decodeCodexExecEnvelopeCalls(
  input: Record<string, unknown>,
): DecodedCodexExecEnvelopeCall[] | null {
  const source = firstNonEmptyString(input.raw, input.value);
  if (!source) return null;

  const tokens = tokenizeExecEnvelope(source);
  if (!tokens) return null;

  const calls = findExecEnvelopeToolCalls(tokens);
  if (!calls || calls.length === 0) return null;

  const decodedCalls: DecodedCodexExecEnvelopeCall[] = [];
  for (const call of calls) {
    const rawInput = decodeExecEnvelopeToolInput(tokens, call);
    if (!rawInput) return null;
    decodedCalls.push({
      rawName: call.name,
      rawInput,
      name: normalizeCodexToolName(call.name),
      input: normalizeCodexToolInput(call.name, rawInput),
      ...sessionToolPayload(call.name),
    });
  }

  return decodedCalls;
}

type JavaScriptTokenKind = 'identifier' | 'number' | 'string' | 'punctuation';

interface JavaScriptToken {
  kind: JavaScriptTokenKind;
  value: string;
}

interface ExecEnvelopeToolCall {
  name: string;
  toolTokenIndex: number;
  openParenTokenIndex: number;
}

function tokenizeExecEnvelope(source: string): JavaScriptToken[] | null {
  const tokens: JavaScriptToken[] = [];

  for (let index = 0; index < source.length;) {
    const char = source[index] ?? '';
    const next = source[index + 1] ?? '';

    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (char === '/' && next === '/') {
      const lineEnd = source.indexOf('\n', index + 2);
      index = lineEnd === -1 ? source.length : lineEnd + 1;
      continue;
    }

    if (char === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      if (commentEnd === -1) return null;
      index = commentEnd + 2;
      continue;
    }

    if (char === '"' || char === "'") {
      const stringToken = readJavaScriptStringToken(source, index);
      if (!stringToken) return null;
      tokens.push({ kind: 'string', value: stringToken.value });
      index = stringToken.end;
      continue;
    }

    // Template literals and slash expressions need a full JavaScript lexer.
    // Preserve the generic exec envelope instead of guessing when they are present.
    if (char === '`' || char === '/') {
      return null;
    }

    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[\w$]/.test(source[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'identifier', value: source.slice(index, end) });
      index = end;
      continue;
    }

    if (/\d/.test(char)) {
      const numberMatch = source.slice(index).match(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (!numberMatch) return null;
      tokens.push({ kind: 'number', value: numberMatch[0] });
      index += numberMatch[0].length;
      continue;
    }

    tokens.push({ kind: 'punctuation', value: char });
    index += 1;
  }

  return tokens;
}

function readJavaScriptStringToken(
  source: string,
  startIndex: number,
): { value: string; end: number } | null {
  const quote = source[startIndex];
  if (quote !== '"' && quote !== "'") return null;

  for (let index = startIndex + 1; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] !== quote) continue;

    const literal = source.slice(startIndex, index + 1);
    if (quote === '"') {
      try {
        const parsed = JSON.parse(literal) as unknown;
        return typeof parsed === 'string' ? { value: parsed, end: index + 1 } : null;
      } catch {
        return null;
      }
    }

    return {
      value: decodeSingleQuotedString(literal.slice(1, -1)),
      end: index + 1,
    };
  }

  return null;
}

function findExecEnvelopeToolCalls(
  tokens: readonly JavaScriptToken[],
): ExecEnvelopeToolCall[] | null {
  const calls: ExecEnvelopeToolCall[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const toolsToken = tokens[index];
    const previousToken = tokens[index - 1];
    if (
      toolsToken?.kind !== 'identifier'
      || toolsToken.value !== 'tools'
      || previousToken?.value === '.'
    ) {
      continue;
    }

    const dotToken = tokens[index + 1];
    const nameToken = tokens[index + 2];
    const openParenToken = tokens[index + 3];
    if (
      dotToken?.value !== '.'
      || nameToken?.kind !== 'identifier'
      || openParenToken?.value !== '('
    ) {
      return null;
    }

    calls.push({
      name: nameToken.value,
      toolTokenIndex: index,
      openParenTokenIndex: index + 3,
    });
  }

  return calls;
}

function decodeExecEnvelopeToolInput(
  tokens: readonly JavaScriptToken[],
  call: ExecEnvelopeToolCall,
): Record<string, unknown> | null {
  const closeParenTokenIndex = findMatchingToken(tokens, call.openParenTokenIndex, '(', ')');
  if (closeParenTokenIndex === null) return null;

  if (call.name === 'apply_patch') {
    const patch = extractApplyPatch(tokens, call, closeParenTokenIndex);
    return patch ? { patch } : null;
  }

  if (call.openParenTokenIndex + 1 === closeParenTokenIndex) return {};

  const parsedArgument = parseStaticJavaScriptValue(tokens, call.openParenTokenIndex + 1);
  if (!parsedArgument || parsedArgument.nextTokenIndex !== closeParenTokenIndex) return null;

  if (
    parsedArgument.value
    && typeof parsedArgument.value === 'object'
    && !Array.isArray(parsedArgument.value)
  ) {
    return parsedArgument.value as Record<string, unknown>;
  }

  return { value: parsedArgument.value };
}

interface ParsedStaticJavaScriptValue {
  value: unknown;
  nextTokenIndex: number;
}

function parseStaticJavaScriptValue(
  tokens: readonly JavaScriptToken[],
  tokenIndex: number,
): ParsedStaticJavaScriptValue | null {
  const token = tokens[tokenIndex];
  if (!token) return null;

  if (token.kind === 'string') {
    return { value: token.value, nextTokenIndex: tokenIndex + 1 };
  }

  if (token.kind === 'number') {
    const value = Number(token.value);
    return Number.isFinite(value)
      ? { value, nextTokenIndex: tokenIndex + 1 }
      : null;
  }

  if (token.kind === 'identifier') {
    if (token.value === 'true') return { value: true, nextTokenIndex: tokenIndex + 1 };
    if (token.value === 'false') return { value: false, nextTokenIndex: tokenIndex + 1 };
    if (token.value === 'null') return { value: null, nextTokenIndex: tokenIndex + 1 };
    return null;
  }

  if (token.value === '-') {
    const numberToken = tokens[tokenIndex + 1];
    if (numberToken?.kind !== 'number') return null;
    const value = -Number(numberToken.value);
    return Number.isFinite(value)
      ? { value, nextTokenIndex: tokenIndex + 2 }
      : null;
  }

  if (token.value === '{') {
    return parseStaticJavaScriptObject(tokens, tokenIndex);
  }

  if (token.value === '[') {
    return parseStaticJavaScriptArray(tokens, tokenIndex);
  }

  return null;
}

function parseStaticJavaScriptObject(
  tokens: readonly JavaScriptToken[],
  openTokenIndex: number,
): ParsedStaticJavaScriptValue | null {
  const value: Record<string, unknown> = {};
  let tokenIndex = openTokenIndex + 1;

  while (tokenIndex < tokens.length) {
    const token = tokens[tokenIndex];
    if (token?.value === '}') {
      return { value, nextTokenIndex: tokenIndex + 1 };
    }
    if (token?.kind !== 'identifier' && token?.kind !== 'string') return null;
    if (tokens[tokenIndex + 1]?.value !== ':') return null;

    const parsedValue = parseStaticJavaScriptValue(tokens, tokenIndex + 2);
    if (!parsedValue) return null;
    value[token.value] = parsedValue.value;
    tokenIndex = parsedValue.nextTokenIndex;

    const separator = tokens[tokenIndex]?.value;
    if (separator === ',') {
      tokenIndex += 1;
      continue;
    }
    if (separator !== '}') return null;
  }

  return null;
}

function parseStaticJavaScriptArray(
  tokens: readonly JavaScriptToken[],
  openTokenIndex: number,
): ParsedStaticJavaScriptValue | null {
  const value: unknown[] = [];
  let tokenIndex = openTokenIndex + 1;

  while (tokenIndex < tokens.length) {
    if (tokens[tokenIndex]?.value === ']') {
      return { value, nextTokenIndex: tokenIndex + 1 };
    }

    const parsedValue = parseStaticJavaScriptValue(tokens, tokenIndex);
    if (!parsedValue) return null;
    value.push(parsedValue.value);
    tokenIndex = parsedValue.nextTokenIndex;

    const separator = tokens[tokenIndex]?.value;
    if (separator === ',') {
      tokenIndex += 1;
      continue;
    }
    if (separator !== ']') return null;
  }

  return null;
}

function extractApplyPatch(
  tokens: readonly JavaScriptToken[],
  call: ExecEnvelopeToolCall,
  closeParenTokenIndex: number,
): string | null {
  const argumentToken = tokens[call.openParenTokenIndex + 1];
  // A literal joined with other values (`"…" + item.name + "…"`) is only the patch's first piece.
  if (argumentToken?.kind === 'string') {
    return call.openParenTokenIndex + 2 === closeParenTokenIndex ? argumentToken.value : null;
  }
  if (argumentToken?.kind !== 'identifier') return null;

  let patch: string | null = null;
  let declarationIndex = -1;
  for (let index = 0; index <= call.toolTokenIndex - 4; index += 1) {
    const declarationToken = tokens[index];
    if (
      declarationToken?.kind === 'identifier'
      && (declarationToken.value === 'const'
        || declarationToken.value === 'let'
        || declarationToken.value === 'var')
      && tokens[index + 1]?.value === argumentToken.value
      && tokens[index + 2]?.value === '='
      && tokens[index + 3]?.kind === 'string'
    ) {
      patch = tokens[index + 3]?.value ?? null;
      declarationIndex = index;
    }
  }

  // Real apply_patch scripts append after the declaration (`patch += "…"`). Earlier += runs before that initializer.
  if (patch !== null) {
    const name = argumentToken.value;
    for (let index = declarationIndex + 4; index + 3 < call.openParenTokenIndex; index += 1) {
      if (tokens[index]?.kind === 'identifier' && tokens[index]?.value === name
        && tokens[index + 1]?.value === '+' && tokens[index + 2]?.value === '='
        && tokens[index + 3]?.kind === 'string') {
        patch += tokens[index + 3]?.value ?? '';
      }
    }
  }

  return patch;
}

function findMatchingToken(
  tokens: readonly JavaScriptToken[],
  openTokenIndex: number,
  open: string,
  close: string,
): number | null {
  let depth = 0;

  for (let index = openTokenIndex; index < tokens.length; index += 1) {
    const value = tokens[index]?.value;
    if (value === open) {
      depth += 1;
    } else if (value === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return null;
}

function decodeSingleQuotedString(value: string): string {
  return value.replace(/\\([\\'"nrtbfv0])/g, (_match, escaped: string) => {
    const escapes: Record<string, string> = {
      '\\': '\\',
      "'": "'",
      '"': '"',
      n: '\n',
      r: '\r',
      t: '\t',
      b: '\b',
      f: '\f',
      v: '\v',
      0: '\0',
    };
    return escapes[escaped] ?? escaped;
  });
}

// ---------------------------------------------------------------------------
// Tool input normalization
// ---------------------------------------------------------------------------

export function normalizeCodexToolInput(
  rawName: string | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (rawName && ['spawn_agent', 'followup_task', 'send_message', 'send_input'].includes(rawName)
    && isCodexEncryptedMessage(input.message)) {
    const displayInput = { ...input };
    delete displayInput.message;
    return displayInput;
  }
  switch (rawName) {
    case 'command_execution':
    case 'shell_command':
    case 'shell':
    case 'exec_command':
      return { command: normalizeCommandValue(input.command ?? input.cmd ?? '') };

    case 'update_plan':
      return { todos: normalizeUpdatePlanTodos(input) };

    case 'request_user_input':
      return { questions: normalizeQuestions(input) };

    case 'request_user_input_async':
      return {
        questions: normalizeQuestions(input).map((question, index) => ({ ...question, id: String(index), isOther: true })),
        replyMode: 'user-message',
      };

    case 'web__run':
      return normalizeWebRunInput(input);

    case 'view_image':
      return {
        ...input,
        file_path: stringifyToolValue(input.path ?? input.file_path),
      };

    case 'web_search':
    case 'web_search_call':
      return normalizeWebSearchInput(input);

    case 'apply_patch':
      return normalizeApplyPatchInput(input);

    default:
      return input;
  }
}

function normalizeUpdatePlanTodos(input: Record<string, unknown>): Array<Record<string, unknown>> {
  const plan = input.plan;
  if (!Array.isArray(plan)) return [];

  return plan.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return { id: '', title: '', status: 'pending' };
    const item = entry as Record<string, unknown>;
    const text = stringifyToolValue(item.step ?? item.title ?? item.content);
    return {
      id: stringifyToolValue(item.id),
      content: text,
      activeForm: text,
      status: stringifyToolValue(item.status) || 'pending',
    };
  });
}

function normalizeQuestions(input: Record<string, unknown>): Array<Record<string, unknown>> {
  const questions = input.questions;
  if (!Array.isArray(questions)) return [];

  return questions.map((entry: unknown, index: number) => {
    if (!entry || typeof entry !== 'object') {
      return {
        question: `Question ${index + 1}`,
        header: `Q${index + 1}`,
        options: [],
        multiSelect: false,
      };
    }
    const item = entry as Record<string, unknown>;
    const options = Array.isArray(item.options)
      ? item.options
          .map((option: unknown) => {
            if (typeof option === 'string') {
              return { label: option, description: '' };
            }
            if (!option || typeof option !== 'object') {
              return null;
            }
            const raw = option as Record<string, unknown>;
            const label = typeof raw.label === 'string' ? raw.label : '';
            const description = typeof raw.description === 'string' ? raw.description : '';
            if (!label) return null;
            return { label, description };
          })
          .filter((option): option is { label: string; description: string } => option !== null)
      : [];

    return {
      question: firstNonEmptyString(item.question, item.title) || `Question ${index + 1}`,
      ...(item.id ? { id: stringifyToolValue(item.id) } : {}),
      header: typeof item.header === 'string' && item.header.trim()
        ? String(item.header)
        : `Q${index + 1}`,
      options,
      multiSelect: Boolean(item.multiSelect ?? item.multi_select),
      ...(item.isSecret === true ? { isSecret: true } : {}),
    };
  });
}

function normalizeCommandValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map(stringifyToolValue)
      .filter(Boolean)
      .join(' ')
      .trim();
  }
  return stringifyToolValue(value);
}

function normalizeWebRunInput(input: Record<string, unknown>): Record<string, unknown> {
  const actions: Record<string, unknown>[] = [];
  const records = (key: string): Record<string, unknown>[] => Array.isArray(input[key])
    ? input[key].filter((value): value is Record<string, unknown> => (
      value !== null && typeof value === 'object' && !Array.isArray(value)
    ))
    : [];
  const queries = [...records('search_query'), ...records('image_query')]
    .map(query => firstNonEmptyString(query.q)).filter(Boolean);
  if (queries.length > 0) {
    actions.push({ actionType: 'search', query: queries[0], ...(queries.length > 1 ? { queries } : {}) });
  }
  for (const request of records('open')) {
    const url = firstNonEmptyString(request.ref_id, request.url);
    if (url) actions.push({ actionType: 'open_page', url });
  }
  for (const request of records('find')) {
    const url = firstNonEmptyString(request.ref_id, request.url);
    const pattern = firstNonEmptyString(request.pattern);
    if (url && pattern) actions.push({ actionType: 'find_in_page', url, pattern });
  }
  for (const request of records('click')) {
    const url = firstNonEmptyString(request.ref_id, request.url);
    if (url) actions.push({ actionType: 'click', url, linkId: stringifyToolValue(request.id) });
  }
  for (const [operation, requests] of Object.entries(input)) {
    if (!['search_query', 'image_query', 'open', 'find', 'click'].includes(operation)
      && Array.isArray(requests) && requests.length > 0) {
      actions.push({ actionType: operation, requests });
    }
  }
  return actions.length > 0
    ? { ...actions[0], ...(actions.length > 1 ? { actions } : {}) }
    : input;
}

/** Native web search fields shared by live app-server items and persisted rollout records. */
export interface CodexWebSearchRequest {
  query?: unknown;
  queries?: unknown;
  url?: unknown;
  pattern?: unknown;
  action?: unknown;
}

export function normalizeCodexWebSearchInput(request: CodexWebSearchRequest): Record<string, unknown> {
  return normalizeWebSearchInput({
    query: request.query,
    queries: request.queries,
    url: request.url,
    pattern: request.pattern,
    action: request.action,
  });
}

/** Native search items carry sources separately; their visible result is only an acknowledgement. */
export const CODEX_WEB_SEARCH_RESULT = 'Search complete';

function normalizeWebSearchInput(input: Record<string, unknown>): Record<string, unknown> {
  const action = input.action && typeof input.action === 'object'
    ? input.action as Record<string, unknown>
    : {};

  const queries = normalizeStringArray(action.queries ?? input.queries);
  const query = firstNonEmptyString(action.query, input.query, queries[0]);
  const url = firstNonEmptyString(action.url, input.url);
  const pattern = firstNonEmptyString(action.pattern, input.pattern);
  const nativeType = firstNonEmptyString(action.type, input.actionType, input.action_type);
  // App-server actions use camelCase names for the shared operation types.
  const explicitType = nativeType === 'openPage' ? 'open_page' : nativeType === 'findInPage' ? 'find_in_page' : nativeType;

  const actionType = explicitType
    || (url && pattern ? 'find_in_page' : url ? 'open_page' : (query || queries.length > 0) ? 'search' : '');

  const normalized: Record<string, unknown> = {};
  if (actionType) normalized.actionType = actionType;
  if (query) normalized.query = query;
  if (queries.length > 0) normalized.queries = queries;
  if (url) normalized.url = url;
  if (pattern) normalized.pattern = pattern;
  return normalized;
}

function normalizeApplyPatchInput(input: Record<string, unknown>): Record<string, unknown> {
  const patch = firstNonEmptyString(input.patch, input.raw, input.value);
  if (!patch) return input;

  const normalized: Record<string, unknown> = { ...input, patch };
  delete normalized.raw;
  delete normalized.value;
  return normalized;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return '';
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const uniqueValues = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    uniqueValues.add(trimmed);
  }

  return [...uniqueValues];
}

/** Polling `write_stdin` calls send no characters; their output belongs to the polled command. */
export function isCodexSilentWriteStdinCall(name: string | undefined, input: Record<string, unknown>): boolean {
  return name === 'write_stdin' && (typeof input.chars !== 'string' || input.chars.length === 0);
}

/** Visible acknowledgement of an async question; the answer arrives as a later user message. */
export const CODEX_ASYNC_QUESTION_RESULT = 'Question sent. Awaiting your reply.';

/** Terminal native item statuses that did not complete the requested work. */
export function isCodexFailedToolStatus(status: unknown): boolean {
  return status === 'failed' || status === 'error' || status === 'cancelled';
}

// ---------------------------------------------------------------------------
// MCP tool normalization
// ---------------------------------------------------------------------------

interface CodexMCPResultPart {
  text?: string;
}

interface CodexMCPResultPayload {
  content?: CodexMCPResultPart[] | null;
  structuredContent?: unknown;
}

export interface NormalizedCodexMCPToolState {
  isError: boolean;
  result?: string;
}

export function normalizeCodexMCPToolCall(server: unknown, tool: unknown, rawArguments: unknown): NormalizedCodexToolCall {
  const serverName = typeof server === 'string' ? server : '';
  const toolName = typeof tool === 'string' ? tool : '';
  const rawName = serverName || toolName ? `mcp__${serverName}__${toolName}` : undefined;
  return { name: normalizeCodexToolName(rawName), input: normalizeCodexMCPToolInput(rawArguments), ...sessionToolPayload(rawName) };
}

/** Whether a normalized tool completes through its own native MCP item, not through script output. */
export function isCodexMCPToolName(name: string): boolean {
  return name.startsWith('mcp__') || isSessionTool(name);
}

/** Code Mode calls MCP tools by identifier-safe names, e.g. `github.fetch` as `github_fetch`. */
export function codexScriptToolNamesMatch(requested: string, native: string): boolean {
  const scriptName = (name: string) => (name.startsWith('mcp__') ? name.replace(/[^A-Za-z0-9_]/g, '_') : name);
  return scriptName(requested) === scriptName(native);
}

export function normalizeCodexMCPToolInput(rawArguments: unknown): Record<string, unknown> {
  if (typeof rawArguments === 'string') {
    return parseCodexArguments(rawArguments);
  }

  if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return rawArguments as Record<string, unknown>;
  }

  return {};
}

export function normalizeCodexMCPToolState(
  rawStatus: unknown,
  resultPayload?: unknown,
  rawError?: unknown,
): NormalizedCodexMCPToolState {
  const status = typeof rawStatus === 'string' ? rawStatus : '';
  const error = typeof rawError === 'string' ? rawError
    : rawError !== null && typeof rawError === 'object' && !Array.isArray(rawError)
      && typeof (rawError as Record<string, unknown>).message === 'string'
      ? (rawError as { message: string }).message
      : '';
  const resultText = extractCodexMCPResultText(resultPayload);
  const isTerminalStatus = status === 'completed' || isCodexFailedToolStatus(status);
  const isError = Boolean(error) || isCodexFailedToolStatus(status);

  let result = error || resultText;
  if (!result && isTerminalStatus) {
    result = status === 'completed' ? 'Completed' : 'Failed';
  }

  return {
    isError,
    ...(result ? { result } : {}),
  };
}

/** The visible result of a completed MCP item, live or persisted. */
export function normalizeCodexMCPToolCompletion(
  rawStatus: unknown,
  resultPayload?: unknown,
  rawError?: unknown,
): { result: string; isError: boolean } {
  const state = normalizeCodexMCPToolState(rawStatus, resultPayload, rawError);
  // A completion without a terminal status or output did not report success.
  return { result: state.result ?? 'Failed', isError: state.isError };
}

function extractCodexMCPResultText(resultPayload?: unknown): string {
  if (!resultPayload || typeof resultPayload !== 'object') return '';

  const { content, structuredContent } = resultPayload as CodexMCPResultPayload;
  const text = Array.isArray(content) ? content
    .map(item => (typeof item?.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join('\n') : '';
  const structured = extractToolResultContent(structuredContent, { fallbackIndent: 2 });
  // A server that sends `structuredContent: {}` serializes to '{}'; do not append that to the text.
  if (text && structured && structured !== '{}') return `${text}\n\n${structured}`;
  return text || structured;
}

// ---------------------------------------------------------------------------
// Tool result normalization
// ---------------------------------------------------------------------------

/** Code-mode exec transport header preceding values emitted by its script. */
const CODE_MODE_SCRIPT_HEADER = /^Script (?:completed|failed|running with cell ID [^\r\n]+)\r?\nWall time [^\r\n]+\r?\nOutput:\r?\n/;

/**
 * Tools whose results should get terminal-style unwrapping.
 * Uses normalized names only — callers always pass through normalizeCodexToolName first.
 */
const TERMINAL_RESULT_TOOLS = new Set([
  'Bash',
  'write_stdin',
]);

export function normalizeCodexToolResult(
  normalizedName: string,
  rawResult: string,
): string {
  if (!rawResult) return rawResult;
  if (normalizedName === 'AskUserQuestion') {
    try {
      const result = JSON.parse(rawResult) as Record<string, unknown> | null;
      if (result?.accepted === true && Object.keys(result).length === 1) {
        return CODEX_ASYNC_QUESTION_RESULT;
      }
    } catch { /* Keep non-JSON question results intact. */ }
  }
  if (normalizedName === 'exec') {
    // Only remove the transport envelope; arbitrary script output may itself
    // contain JSON objects or "Output:" labels that must remain intact.
    return rawResult.replace(CODE_MODE_SCRIPT_HEADER, '');
  }
  if (!TERMINAL_RESULT_TOOLS.has(normalizedName)) return rawResult;
  return unwrapTerminalResult(rawResult);
}

function isImageContentPart(part: unknown): boolean {
  return !!part && typeof part === 'object' && !Array.isArray(part)
    && (part as Record<string, unknown>).type === 'input_image';
}

export function stringifyCodexToolOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';

  if (Array.isArray(value)) {
    const textParts = value
      .map(part => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) return '';
        const text = (part as Record<string, unknown>).text;
        return typeof text === 'string' ? text : '';
      })
      .filter(Boolean);
    if (textParts.length > 0) return textParts.join('');
    // Image payloads have no text projection; stringifying them would copy base64 into result text.
    const nonImageParts = value.filter(part => !isImageContentPart(part));
    if (nonImageParts.length < value.length) {
      return nonImageParts.length > 0 ? stringifyUnknown(nonImageParts) : '';
    }
  }

  return stringifyUnknown(value);
}

export function extractCodexExecCellId(output: string): string | undefined {
  const match = output.trimStart().match(/^Script running with cell ID\s+([^\n]+)/i);
  return match?.[1]?.trim() || undefined;
}

export function readCodexExecCellIdArgument(
  input: Record<string, unknown>,
): string | undefined {
  const value = input.cell_id ?? input.cellId;
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function appendCodexCommandOutput(previous: string | undefined, next: string): string {
  if (!next) return previous ?? '';
  if (!previous) return next;
  if (previous.endsWith('\n') || next.startsWith('\n')) return previous + next;
  return `${previous}\n${next}`;
}

/** Literal stdout from a unified exec JSON result, optionally behind a code-mode truncation notice. */
function readUnifiedExecOutput(text: string): string | undefined {
  const transport = text
    .replace(/^Warning: truncated output \(original token count: \d+\)\r?\nTotal output lines: \d+\r?\n\r?\n/, '')
    .trim();
  if (!transport.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(transport) as Record<string, unknown>;
    return typeof parsed.output === 'string' && ('chunk_id' in parsed || 'wall_time_seconds' in parsed)
      ? parsed.output
      : undefined;
  } catch {
    return undefined;
  }
}

function unwrapTerminalResult(raw: string): string {
  const body = raw.replace(CODE_MODE_SCRIPT_HEADER, '');
  const unifiedExecOutput = readUnifiedExecOutput(body);
  if (unifiedExecOutput !== undefined) return unifiedExecOutput;
  // Other values a script emits are literal output.
  if (body !== raw) return body;

  let result = raw;

  // Unwrap JSON { output: "..." } wrapper
  const trimmed = result.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { output?: unknown };
      if (typeof parsed.output === 'string') {
        result = parsed.output;
      }
    } catch { /* not JSON, keep as-is */ }
  }

  // Strip "Output:\n" prefix
  const outputMarker = 'Output:\n';
  const markerIndex = result.indexOf(outputMarker);
  if (markerIndex >= 0) {
    result = result.slice(markerIndex + outputMarker.length);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Request matching
// ---------------------------------------------------------------------------

/**
 * Whether a native item performs the request of a decoded raw call. Native items
 * carry no raw call ID, so callers attribute them only on a unique match.
 */
export function codexToolRequestsMatch(
  name: string,
  requested: Record<string, unknown>,
  native: Record<string, unknown>,
): boolean {
  if (name !== 'WebSearch') return stableValueKey(requested) === stableValueKey(native);
  if (Array.isArray(requested.actions) && requested.actions.length > 1) {
    return requested.actions.some(action => (
      action !== null && typeof action === 'object' && !Array.isArray(action)
      && codexToolRequestsMatch(name, action as Record<string, unknown>, native)
    ));
  }
  const requestedWeb = normalizeComparedWebInput(requested);
  const nativeWeb = normalizeComparedWebInput(native);
  // Native reference-based opens and clicks can expose only an `other` action.
  if (nativeWeb.actionType === 'other' && (requestedWeb.actionType === 'open_page' || requestedWeb.actionType === 'click')) {
    return true;
  }
  // Native find events can retain the pattern but omit the opaque page reference.
  if (nativeWeb.actionType === 'find_in_page' && !nativeWeb.url) {
    delete requestedWeb.url;
  }
  return stableValueKey(requestedWeb) === stableValueKey(nativeWeb);
}

function normalizeComparedWebInput(input: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...input };
  if (normalized.actionType === 'open_page' || normalized.actionType === 'find_in_page') {
    delete normalized.query;
    delete normalized.queries;
  } else if (Array.isArray(normalized.queries) && normalized.queries.length > 0) {
    // The query field can be a display summary (first query + " ...").
    // Compare the actual query list when the native event supplies it.
    normalized.query = normalized.queries[0];
    if (normalized.queries.length === 1) {
      delete normalized.queries;
    }
  }
  return normalized;
}

export function stableValueKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableValueKey).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableValueKey(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

// ---------------------------------------------------------------------------
// Error detection
// ---------------------------------------------------------------------------

export function isCodexToolOutputError(output: string): boolean {
  if (/^Script failed(?:\r?\n|$)/.test(output.trimStart())) return true;
  const exitCodeMatch = output.match(/(?:Exit code:|Process exited with code)\s*(\d+)/i);
  if (exitCodeMatch) {
    return Number(exitCodeMatch[1]) !== 0;
  }

  const trimmed = output.trim();

  // Detect "Error:" / "error:" prefix
  if (/^[Ee]rror:/.test(trimmed)) return true;

  // Detect JSON { "error": ... } wrapper
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if ('error' in parsed) return true;
    } catch { /* not JSON */ }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

export function parseCodexArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}
