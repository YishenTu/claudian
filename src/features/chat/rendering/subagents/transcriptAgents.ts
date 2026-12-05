import type { ProviderId } from '@/core/providers/types';
import type { ChatMessage, SubagentInfo, ToolCallInfo } from '@/core/types';
import { resolveStoredTaskSubagent } from '@/features/chat/rendering/subagents/storedTaskSubagent';
import { resolveSubagentAdapter } from '@/features/chat/rendering/subagents/subagentAdapterResolution';

/** One call that started or continued an agent, with the record the transcript holds for it. */
export interface TranscriptAgentRun {
  readonly toolCallId: string;
  /**
   * The run's place in the transcript: its message and call. Unique even where a provider reuses a
   * call id for a follow-up, as OpenCode can.
   */
  readonly key: string;
  readonly info: SubagentInfo;
  /** Order of the call among all agent calls in the transcript. */
  readonly position: number;
}

/** An agent as the main transcript records it: every call that ran it, oldest first. */
export interface TranscriptAgent {
  /**
   * The first run's key (its message and call id; call ids can repeat across messages). It never
   * changes, even when the provider names the agent only later, so rows, open histories and cards
   * keep pointing at the same agent.
   */
  readonly identity: string;
  readonly agentId?: string;
  /** What its provider states about the agent where its first spawn named it, as worded for display. */
  readonly facts: readonly string[];
  readonly runs: readonly TranscriptAgentRun[];
}

/**
 * The subagent record a transcript tool call stands for, or null when the call is not an agent's
 * spawn or continuation under the conversation's provider.
 */
export function resolveTranscriptSubagent(
  providerId: ProviderId, toolCall: ToolCallInfo, siblings: readonly ToolCallInfo[], tracked = false,
): SubagentInfo | null {
  const adapter = resolveSubagentAdapter(providerId, toolCall.name);
  if (adapter?.protocol === 'managed-agent') {
    return adapter.isSpawnTool(toolCall.name) ? resolveStoredTaskSubagent(toolCall) : null;
  }
  if (adapter?.protocol !== 'lifecycle') return null;
  if (!adapter.isSpawnTool(toolCall.name) && toolCall.subagent?.lifecycleSource !== 'session') return null;
  // As the transcript's card does: a tracked agent shows its live record; a settled one the record its
  // adapter builds, which folds in sibling calls such as a later wait's result.
  if (tracked && toolCall.subagent) return toolCall.subagent;
  return adapter.buildSubagentInfo(toolCall, [...siblings]);
}

/**
 * Agents the main thread ran, oldest first by their first call. Calls that share a native agent id
 * are one agent's runs. Agents a subagent spawned stay inside that subagent's record.
 */
export function collectTranscriptAgents(
  providerId: ProviderId, messages: readonly ChatMessage[], isTracking: (toolCallId: string) => boolean = () => false,
): TranscriptAgent[] {
  // Keyed by native agent id when known, which joins a continued agent's later calls to its first.
  const agents = new Map<string, { agentId?: string; facts: readonly string[]; runs: TranscriptAgentRun[] }>();
  let position = 0;
  for (const message of messages) {
    if (message.isRebuiltContext) continue;
    const toolCalls = message.toolCalls ?? [];
    for (const toolCall of toolCalls) {
      const info = resolveTranscriptSubagent(providerId, toolCall, toolCalls, isTracking(toolCall.id));
      if (!info) continue;
      // Call ids can repeat across messages (OpenCode reuses them), so an unnamed agent goes by its message too.
      const group = info.agentId ?? runKey(message.id, toolCall.id);
      const agent = agents.get(group) ?? { ...(info.agentId ? { agentId: info.agentId } : {}), facts: [], runs: [] };
      agent.runs.push({ toolCallId: toolCall.id, key: runKey(message.id, toolCall.id), info, position: position++ });
      if (agent.facts.length === 0) agent.facts = resolveSubagentAdapter(providerId, toolCall.name)?.describeSpawn?.(toolCall) ?? [];
      agents.set(group, agent);
    }
  }
  return [...agents.values()].map(agent => ({ identity: agent.runs[0].key, ...agent }));
}

/** The agent with each run's current record, as the transcript holds it now. */
export function refreshTranscriptAgent(
  providerId: ProviderId, messages: readonly ChatMessage[], agent: TranscriptAgent, isTracking: (toolCallId: string) => boolean,
): TranscriptAgent {
  const runs = agent.runs.map(run => {
    // The holder's id prefixes the run's key; comparing ids builds no key per message.
    const holderId = run.key.slice(0, -(run.toolCallId.length + 1));
    const toolCalls = messages.find(message => message.id === holderId)?.toolCalls;
    const toolCall = toolCalls?.find(candidate => candidate.id === run.toolCallId);
    const info = toolCall && toolCalls ? resolveTranscriptSubagent(providerId, toolCall, toolCalls, isTracking(run.toolCallId)) : null;
    return info ? { ...run, info } : run;
  });
  return { ...agent, runs };
}

/**
 * An agent that `parent` started, by the call that started it, as `parent`'s runs record it. Such
 * an agent has one run; its record is the one its parent's run holds.
 */
export function nestedTranscriptAgent(providerId: ProviderId, parent: TranscriptAgent, toolCallId: string): TranscriptAgent | null {
  for (const run of parent.runs) {
    const toolCall = run.info.toolCalls.find(candidate => candidate.id === toolCallId);
    const info = toolCall && resolveTranscriptSubagent(providerId, toolCall, run.info.toolCalls);
    if (!toolCall || !info) continue;
    const facts = resolveSubagentAdapter(providerId, toolCall.name)?.describeSpawn?.(toolCall) ?? [];
    return { identity: toolCallId, ...(info.agentId ? { agentId: info.agentId } : {}), facts, runs: [{ toolCallId, key: runKey(run.key, toolCallId), info, position: 0 }] };
  }
  return null;
}

export function runKey(holderId: string, toolCallId: string): string {
  return `${holderId}/${toolCallId}`;
}
