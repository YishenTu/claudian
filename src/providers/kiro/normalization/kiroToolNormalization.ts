import {
  type ACPResolvedToolRawName,
  ACPToolStreamAdapter,
  type ACPToolStreamPresentationAdapter,
} from '@/providers/acp/ACPToolStreamAdapter';

import {
  TOOL_BASH,
  TOOL_DELETE,
  TOOL_EDIT,
  TOOL_GREP,
  TOOL_LS,
  TOOL_READ,
  TOOL_WEB_FETCH,
  TOOL_WEB_SEARCH,
  TOOL_WRITE,
} from '../../../core/tools/toolNames';
import type { ToolResultDetails } from '../../../core/types';

/**
 * Known `kiro-cli` native tool identifiers, mapped to Claudian's shared tool
 * constants so permission policy (read-only detection), icons, and diff
 * rendering behave the same as for Claude/Grok tool calls.
 *
 * `kiro-cli` is expected to report standard ACP `kind` categories (read,
 * edit, delete, search, execute, fetch, other) on every tool call, so an
 * unrecognized native name still renders correctly through that fallback.
 * This map only improves presentation for names we can confirm; it is safe
 * to extend as real `kiro-cli acp` traffic reveals more native tool names.
 */
const KIRO_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  execute_bash: TOOL_BASH,
  executebash: TOOL_BASH,
  file_search: TOOL_GREP,
  filesearch: TOOL_GREP,
  fs_read: TOOL_READ,
  fsread: TOOL_READ,
  grep_search: TOOL_GREP,
  grepsearch: TOOL_GREP,
  list_directory: TOOL_LS,
  listdirectory: TOOL_LS,
  web_fetch: TOOL_WEB_FETCH,
  webfetch: TOOL_WEB_FETCH,
  web_search: TOOL_WEB_SEARCH,
  websearch: TOOL_WEB_SEARCH,
};

/** `fs_write` covers create, replace, insert, and append; only `create` is a fresh write. */
const FS_WRITE_NAMES = new Set(['fs_write', 'fswrite']);
const FS_WRITE_CREATE_COMMANDS = new Set(['create']);
const FS_DELETE_NAMES = new Set(['fs_delete', 'fsdelete']);

export function normalizeKiroToolName(
  rawName: string | undefined,
  rawInput?: unknown,
): string {
  const normalized = (rawName ?? '').trim();
  const lookup = normalized.toLowerCase();

  if (FS_WRITE_NAMES.has(lookup)) {
    const command = isRecord(rawInput) && typeof rawInput.command === 'string'
      ? rawInput.command.toLowerCase()
      : undefined;
    return command && FS_WRITE_CREATE_COMMANDS.has(command) ? TOOL_WRITE : TOOL_EDIT;
  }

  if (FS_DELETE_NAMES.has(lookup)) {
    return TOOL_DELETE;
  }

  return Object.hasOwn(KIRO_TOOL_NAME_MAP, lookup) ? KIRO_TOOL_NAME_MAP[lookup] : (normalized || 'tool');
}

export function normalizeKiroToolInput(
  rawName: string | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const lookup = (rawName ?? '').trim().toLowerCase();
  if ((FS_WRITE_NAMES.has(lookup) || FS_DELETE_NAMES.has(lookup)) && input.path !== undefined && input.file_path === undefined) {
    return { ...input, file_path: input.path };
  }
  return input;
}

/**
 * Resolves the native tool name the same way across a call's lifetime: a title set once
 * (ACP's human-readable label) is kept; otherwise the ACP `kind` category is used until a
 * title arrives.
 */
export function resolveKiroRawToolName(
  currentRawName: ACPResolvedToolRawName | undefined,
  update: { kind?: string | null; title?: string | null },
): ACPResolvedToolRawName {
  if (currentRawName?.provenance === 'title') {
    return currentRawName;
  }
  const title = update.title?.trim();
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

const KIRO_TOOL_PRESENTATION_ADAPTER: ACPToolStreamPresentationAdapter = {
  normalizeToolInput: (rawName, input) => normalizeKiroToolInput(rawName, input),
  normalizeToolName: (rawName, rawInput) => normalizeKiroToolName(rawName, rawInput),
  normalizeToolResultDetails: (): ToolResultDetails | undefined => undefined,
  resolveRawToolName: resolveKiroRawToolName,
};

export function createKiroToolStreamAdapter(): ACPToolStreamAdapter {
  return new ACPToolStreamAdapter(KIRO_TOOL_PRESENTATION_ADAPTER);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
