import { spawnInputFacts } from '../../../core/providers/spawnInputFacts';
import type {
  ProviderSubagentLifecycleAdapter,
  ProviderSubagentWaitResult,
  ProviderSubagentWaitStatus,
} from '../../../core/providers/types';
import type { SubagentInfo, ToolCallInfo } from '../../../core/types';
import {
  GROK_SUBAGENT_CLOSE_TOOL_NAMES,
  GROK_SUBAGENT_SPAWN_TOOL_NAMES,
  GROK_SUBAGENT_WAIT_TOOL_NAMES,
} from './grokLifecycleToolNames';

const GROK_SUBAGENT_SPAWN_TOOLS: ReadonlySet<string> = new Set(GROK_SUBAGENT_SPAWN_TOOL_NAMES);
const GROK_SUBAGENT_WAIT_TOOLS: ReadonlySet<string> = new Set(GROK_SUBAGENT_WAIT_TOOL_NAMES);
const GROK_SUBAGENT_CLOSE_TOOLS: ReadonlySet<string> = new Set(GROK_SUBAGENT_CLOSE_TOOL_NAMES);

interface GrokTaskResult {
  id?: string;
  output?: string;
  state: 'completed' | 'error' | 'running' | 'unknown';
}

function normalizedName(name: string): string {
  return name.trim().toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJSON(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function getRawOutput(toolCall: ToolCallInfo | undefined, raw: string | undefined): unknown {
  return toolCall?.providerPayload?.rawOutput ?? parseJSON(raw);
}

function extractTaskId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.match(/\b(?:task|subagent|agent)_id\s*[:=]\s*["']?([a-zA-Z0-9._:-]+)/i)?.[1];
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = extractTaskId(item);
      if (id) return id;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const direct = firstString(value, ['task_id', 'subagent_id', 'agent_id', 'id']);
  if (direct) return direct;
  for (const key of ['text', 'output', 'message', 'result', 'Result'] as const) {
    const id = extractTaskId(value[key]);
    if (id) return id;
  }
  return undefined;
}

function extractText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    const parts = value.map(extractText).filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join('\n') : undefined;
  }
  if (!isRecord(value)) return undefined;

  const direct = firstString(value, ['output', 'text', 'error', 'message', 'result']);
  if (direct) return direct;
  if (value.Result !== undefined) return extractText(value.Result);
  return undefined;
}

function classifyTaskState(value: unknown): GrokTaskResult['state'] {
  if (!isRecord(value)) return 'unknown';
  const status = firstString(value, ['status', 'state', 'type'])?.toLowerCase();
  if (!status) return 'unknown';
  if (/cancel|error|fail|kill/.test(status)) return 'error';
  if (/complete|success|finish|done/.test(status)) return 'completed';
  if (/pending|running|progress|start|timeout/.test(status)) return 'running';
  return 'unknown';
}

function parseTaskResults(value: unknown): GrokTaskResult[] {
  if (Array.isArray(value)) return value.flatMap(parseTaskResults);
  if (!isRecord(value)) return [];
  if (value.Result !== undefined) return parseTaskResults(value.Result);

  const directId = extractTaskId(value);
  if (directId) {
    return [{ id: directId, output: extractText(value), state: classifyTaskState(value) }];
  }

  const keyedResults: GrokTaskResult[] = [];
  for (const [id, child] of Object.entries(value)) {
    if (!isRecord(child)) continue;
    keyedResults.push({
      id,
      output: extractText(child),
      state: classifyTaskState(child),
    });
  }
  return keyedResults;
}

function getTargetIds(toolCall: ToolCallInfo): string[] {
  const result = new Set<string>();
  const singular = toolCall.input.task_id;
  if (typeof singular === 'string' && singular) result.add(singular);
  const plural = toolCall.input.task_ids;
  if (Array.isArray(plural)) {
    for (const value of plural) {
      if (typeof value === 'string' && value) result.add(value);
    }
  }
  return [...result];
}

function getLifecycleTargetIds(toolCall: ToolCallInfo): string[] {
  const targetIds = new Set(getTargetIds(toolCall));
  const waitResult = extractGrokWaitResult(toolCall.result, toolCall);
  for (const taskId of Object.keys(waitResult.statuses)) {
    targetIds.add(taskId);
  }
  return [...targetIds];
}

export function extractGrokSpawnResult(
  raw: string | undefined,
  toolCall?: ToolCallInfo,
): { agentId?: string } {
  const inputId = toolCall && typeof toolCall.input.task_id === 'string'
    ? toolCall.input.task_id
    : undefined;
  const outputId = extractTaskId(getRawOutput(toolCall, raw));
  return { ...(inputId || outputId ? { agentId: inputId || outputId } : {}) };
}

export function extractGrokWaitResult(
  raw: string | undefined,
  toolCall?: ToolCallInfo,
): ProviderSubagentWaitResult {
  const statuses: Record<string, ProviderSubagentWaitStatus> = {};
  const rawOutput = getRawOutput(toolCall, raw);
  const targets = toolCall ? getTargetIds(toolCall) : [];
  const parsedResults = parseTaskResults(rawOutput);
  const renderedText = extractText(rawOutput) ?? (typeof raw === 'string' ? raw.trim() : '');
  const timedOut = isRecord(rawOutput) && rawOutput.timed_out === true
    || /timed?\s*out|still running|in progress/i.test(renderedText);

  for (const result of parsedResults) {
    const id = result.id ?? (targets.length === 1 ? targets[0] : undefined);
    if (!id || result.state === 'running') continue;
    if (result.state === 'error') {
      statuses[id] = { error: result.output || 'Task failed' };
    } else if (result.state === 'completed') {
      statuses[id] = { completed: result.output || 'DONE' };
    }
  }

  if (Object.keys(statuses).length === 0 && targets.length === 1 && !timedOut && renderedText) {
    const id = targets[0];
    if (toolCall?.status === 'error' || /cancel|error|fail|kill/i.test(renderedText)) {
      statuses[id] = { error: renderedText };
    } else {
      statuses[id] = { completed: renderedText };
    }
  }

  return { statuses, timedOut };
}

function isBackgroundSpawn(spawnToolCall: ToolCallInfo): boolean {
  return spawnToolCall.input.run_in_background === true
    || spawnToolCall.input.background === true;
}

function getDescription(spawnToolCall: ToolCallInfo): string {
  if (typeof spawnToolCall.input.description === 'string' && spawnToolCall.input.description.trim()) {
    return spawnToolCall.input.description.trim();
  }
  if (typeof spawnToolCall.input.subagent_type === 'string' && spawnToolCall.input.subagent_type.trim()) {
    return `${spawnToolCall.input.subagent_type.trim()} subagent`;
  }
  return 'Grok Build subagent';
}

function getPrompt(spawnToolCall: ToolCallInfo): string {
  return typeof spawnToolCall.input.prompt === 'string' ? spawnToolCall.input.prompt : '';
}

function matchesSpawn(lifecycleToolCall: ToolCallInfo, taskId: string | undefined): boolean {
  if (!taskId) return false;
  return getLifecycleTargetIds(lifecycleToolCall).includes(taskId);
}

/** A subagent's end as Grok's `subagent_finished` reports it, live and in saved history. */
export interface GrokSubagentFinish {
  readonly result?: string;
  readonly status: 'completed' | 'error' | 'cancelled';
  readonly subagentId: string;
}

export function readGrokSubagentFinish(update: unknown): GrokSubagentFinish | null {
  if (!isRecord(update) || update.sessionUpdate !== 'subagent_finished') return null;
  if (typeof update.subagent_id !== 'string' || !update.subagent_id) return null;
  const status = update.status === 'completed' || update.status === 'cancelled' ? update.status : 'error';
  const result = firstString(update, [status === 'completed' ? 'output' : 'error']);
  return { ...(result ? { result } : {}), status, subagentId: update.subagent_id };
}

/** The card a spawn's `subagent_finished` settles; later wait or kill results leave it as is. */
export function settleGrokSubagent(info: SubagentInfo, finish: GrokSubagentFinish): SubagentInfo {
  return {
    ...info,
    asyncStatus: finish.status,
    lifecycleSource: 'session',
    status: finish.status,
    ...(finish.result ? { result: finish.result } : {}),
  };
}

export function buildGrokSubagentInfo(
  spawnToolCall: ToolCallInfo,
  siblingToolCalls: ToolCallInfo[] = [],
): SubagentInfo {
  const session = spawnToolCall.subagent?.lifecycleSource === 'session' ? spawnToolCall.subagent : null;
  // A foreground call that ended settles a card still running on the session's record (no finish came), and
  // keeps the calls that record shows.
  if (session && !(session.mode === 'sync' && session.status === 'running' && spawnToolCall.status !== 'running')) {
    return session;
  }
  if (session) {
    return { ...buildGrokSubagentInfo({ ...spawnToolCall, subagent: undefined }, siblingToolCalls),
      ...(session.agentId ? { agentId: session.agentId } : {}), lifecycleSource: 'session', toolCalls: session.toolCalls };
  }
  const mode = isBackgroundSpawn(spawnToolCall) ? 'async' : 'sync';
  const launch = extractGrokSpawnResult(spawnToolCall.result, spawnToolCall);
  const base: SubagentInfo = {
    id: spawnToolCall.id,
    description: getDescription(spawnToolCall),
    prompt: getPrompt(spawnToolCall),
    mode,
    isExpanded: false,
    status: 'running',
    toolCalls: [],
    ...(launch.agentId ? { agentId: launch.agentId } : {}),
  };

  if (spawnToolCall.status === 'error') {
    const result = extractText(getRawOutput(spawnToolCall, spawnToolCall.result))
      ?? spawnToolCall.result;
    return {
      ...base,
      ...(mode === 'async' ? { asyncStatus: 'error' as const } : {}),
      result,
      status: 'error',
    };
  }

  if (mode === 'sync') {
    if (spawnToolCall.status !== 'completed') return base;
    return {
      ...base,
      result: extractText(getRawOutput(spawnToolCall, spawnToolCall.result))
        ?? spawnToolCall.result,
      status: 'completed',
    };
  }

  for (const lifecycleToolCall of siblingToolCalls) {
    if (!matchesSpawn(lifecycleToolCall, launch.agentId)) continue;
    const name = normalizedName(lifecycleToolCall.name);
    if (GROK_SUBAGENT_CLOSE_TOOLS.has(name) && lifecycleToolCall.status !== 'running') {
      // A kill that went through stopped the agent; one that failed leaves it failed.
      const status = lifecycleToolCall.status === 'completed' ? 'cancelled' : 'error';
      return {
        ...base,
        asyncStatus: status,
        result: extractText(getRawOutput(lifecycleToolCall, lifecycleToolCall.result))
          ?? lifecycleToolCall.result
          ?? 'Task cancelled',
        status,
      };
    }
    if (!GROK_SUBAGENT_WAIT_TOOLS.has(name) || lifecycleToolCall.status === 'running') continue;

    const waitResult = extractGrokWaitResult(lifecycleToolCall.result, lifecycleToolCall);
    const taskStatus = launch.agentId ? waitResult.statuses[launch.agentId] : undefined;
    if (taskStatus?.completed) {
      return {
        ...base,
        asyncStatus: 'completed',
        result: taskStatus.completed,
        status: 'completed',
      };
    }
    const failure = taskStatus?.error ?? taskStatus?.failed;
    if (failure) {
      return { ...base, asyncStatus: 'error', result: failure, status: 'error' };
    }
  }

  return {
    ...base,
    asyncStatus: launch.agentId ? 'running' : 'pending',
  };
}

export const grokSubagentLifecycleAdapter: ProviderSubagentLifecycleAdapter = {
  protocol: 'lifecycle',
  // Without a description, the type already names the agent.
  describeSpawn(toolCall) {
    return spawnInputFacts(toolCall.input, ['description']).length ? spawnInputFacts(toolCall.input, ['subagent_type']) : [];
  },
  isHiddenTool(name) {
    const normalized = normalizedName(name);
    return GROK_SUBAGENT_WAIT_TOOLS.has(normalized)
      || GROK_SUBAGENT_CLOSE_TOOLS.has(normalized);
  },
  isToolCallFullyOwned(toolCall, agentIdToSpawnId) {
    const targetIds = getLifecycleTargetIds(toolCall);
    return targetIds.length > 0 && targetIds.every(taskId => agentIdToSpawnId.has(taskId));
  },
  isSpawnTool(name) {
    return GROK_SUBAGENT_SPAWN_TOOLS.has(normalizedName(name));
  },
  isWaitTool(name) {
    return GROK_SUBAGENT_WAIT_TOOLS.has(normalizedName(name));
  },
  isCloseTool(name) {
    return GROK_SUBAGENT_CLOSE_TOOLS.has(normalizedName(name));
  },
  resolveSpawnToolIds(lifecycleToolCall, agentIdToSpawnId) {
    const spawnIds = new Set<string>();
    for (const taskId of getLifecycleTargetIds(lifecycleToolCall)) {
      const spawnId = agentIdToSpawnId.get(taskId);
      if (spawnId) spawnIds.add(spawnId);
    }
    return [...spawnIds];
  },
  buildSubagentInfo: buildGrokSubagentInfo,
  extractSpawnResult: extractGrokSpawnResult,
  extractWaitResult: extractGrokWaitResult,
};
