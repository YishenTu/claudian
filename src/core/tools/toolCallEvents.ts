import type {
  ProviderToolCompletedEvent,
  ProviderToolOutputEvent,
  ProviderToolStartedEvent,
  WithoutEventScope,
} from '../execution/ProviderExecutionEvent';
import type { ToolCallInfo } from '../types';
import { resolveToolDiffData } from './toolDiff';
import { isWriteEditTool } from './toolNames';
import { applyToolResultPresentation } from './toolResultDetails';

/** A tool call's start, streamed output or end. */
export type ToolCallEvent = WithoutEventScope<ProviderToolStartedEvent | ProviderToolOutputEvent | ProviderToolCompletedEvent>;

/**
 * Folds one tool event into the calls a provider keeps for a card outside the chat's own stream, such as a
 * background subagent's: a start adds the call or updates its input, output appends, and the end settles it, with
 * the diff of a successful edit. False when the event belongs to no call it has seen start.
 */
export function applyToolCallEvent(calls: ToolCallInfo[], event: ToolCallEvent): boolean {
  const index = calls.findIndex(call => call.id === event.toolCallId);
  const previous: ToolCallInfo | undefined = calls[index];
  let next: ToolCallInfo;
  if (event.type === 'tool_started') {
    next = {
      ...previous, id: event.toolCallId, input: { ...event.input }, name: event.name, status: previous?.status ?? 'running',
    };
  } else if (!previous) {
    return false;
  } else if (event.type === 'tool_output') {
    next = { ...previous, ...(event.content ? { result: (previous.result ?? '') + event.content } : {}) };
  } else {
    next = { ...previous, result: event.content ?? previous.result, status: event.isError ? 'error' : 'completed' };
    // A failed edit changed nothing.
    if (!event.isError && isWriteEditTool(next.name)) next.diffData = resolveToolDiffData(event.resultDetails?.diff, next);
  }
  if (event.type !== 'tool_started') applyToolResultPresentation(next, event.resultDetails);
  const providerPayload = event.providerPayload ? { ...previous?.providerPayload, ...event.providerPayload } : previous?.providerPayload;
  if (providerPayload) next.providerPayload = providerPayload;
  if (index < 0) calls.push(next);
  else calls[index] = next;
  return true;
}
