import { decodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import { resolveToolDiffData } from '@/core/tools/toolDiff';
import { isWriteEditTool } from '@/core/tools/toolNames';
import { applyToolResultPresentation } from '@/core/tools/toolResultDetails';
import type { ChatMessage, ImageAttachment, SubagentInfo, ToolCallInfo } from '@/core/types';
import { mapWithConcurrency } from '@/utils/concurrency';
import { isRecord } from '@/utils/plainData';

import { DeepSeekOutput, type DeepSeekOutputEvent, deepseekText } from '../normalization/DeepSeekOutput';
import { DeepSeekSubagents } from '../normalization/DeepSeekSubagents';
import type { DeepSeekReader } from '../remote/DeepSeekRemoteClient';
import { encodeDeepSeekCheckpoint } from '../types';
import { materializeDeepSeekToolImages, readDeepSeekImages } from './DeepSeekImages';
import { type DeepSeekRecord, readDeepSeekJournal, readDeepSeekProjection } from './DeepSeekJournal';

/** Native reads a history load keeps in flight at once, on the process every DeepSeek session shares. */
const HISTORY_READ_CONCURRENCY = 4;

/**
 * Starts reads a few at a time in item order, for a consumer that awaits every item's read in that order and
 * stops at the first failure. Each settled read starts the next before the consumer resumes, so the read the
 * consumer asks for next has always started. Once an item's read fails, reads of later items issue no further
 * native requests, so no work continues past the error the consumer reports; earlier reads still finish, since
 * their errors come first.
 */
function readInOrder<T, U>(
  client: DeepSeekReader,
  items: readonly T[],
  read: (client: DeepSeekReader, item: T) => Promise<U>,
): (item: T) => Promise<U> {
  const positions = new Map(items.map((item, index) => [item, index]));
  const reads: Array<Promise<U>> = [];
  let failedAt = Infinity;
  let next = 0;
  let running = 0;
  const start = (): void => {
    while (running < HISTORY_READ_CONCURRENCY && next < items.length && next < failedAt) {
      const index = next++;
      running++;
      const gated: DeepSeekReader = {
        call: (...args) => (index > failedAt
          ? Promise.reject(new Error('DeepSeek history read stopped after an earlier failure.'))
          : client.call(...args)),
      };
      const pending = read(gated, items[index]).then((value) => {
        running--;
        start();
        return value;
      }, (error: unknown) => {
        running--;
        failedAt = Math.min(failedAt, index);
        throw error;
      });
      // The consumer observes each read in order; a later failure must not surface as unhandled first.
      pending.catch(() => undefined);
      reads[index] = pending;
    }
  };
  start();
  return item => reads[positions.get(item) ?? -1] ?? Promise.reject(new Error('DeepSeek history read was not started.'));
}

/** Fixed-cut pages arrive newest first, each in sequence order. */
async function readJournalRecords(pages: AsyncIterable<DeepSeekRecord[]>): Promise<DeepSeekRecord[]> {
  const newestFirst: DeepSeekRecord[][] = [];
  for await (const page of pages) newestFirst.push(page);
  return newestFirst.reverse().flat();
}

/** Replacement copies change model context; the native chat retains append-origin history. Failed attempts are native diagnostics, not committed assistant messages. */
function isReplayed(record: DeepSeekRecord): boolean {
  return (record.surfaceOp === undefined || record.surfaceOp === 'append') && record.type !== 'assistant/attempt';
}

function isUserInput(record: DeepSeekRecord): boolean {
  return record.type === 'user/message' && isRecord(record.data.source) && record.data.source.kind === 'user';
}

function isOutputRecord(record: DeepSeekRecord): boolean {
  return record.type.startsWith('assistant/') || record.type.startsWith('tool/') || record.type === 'compaction/end' || record.type === 'request/context';
}

/** Replayed user input and output: the records whose native image reads replay awaits, each in record order. */
function readsImages(record: DeepSeekRecord): boolean {
  return isReplayed(record) && (isUserInput(record) || isOutputRecord(record));
}

/** The native image reads a record needs: its input images, or its output with tool images materialized. */
type RecordImages = { kind: 'input'; images: ImageAttachment[] } | { kind: 'output'; record: DeepSeekRecord };

async function readRecordImages(client: DeepSeekReader, sessionId: string, record: DeepSeekRecord): Promise<RecordImages> {
  if (isUserInput(record)) return { kind: 'input', images: await readDeepSeekImages(client, sessionId, record.data.content) };
  return { kind: 'output', record: await materializeDeepSeekToolImages(client, sessionId, record) };
}

interface ReplayTurn {
  readonly scope: { phase: 'unscoped' } | { phase: 'open'; turnId: string; startedAt: number };
  // A turn may contain only notices. Output starts with the first output record and spans steers.
  output?: DeepSeekOutput;
  // A steer starts another reply inside the same native turn.
  reply: { kind: 'automatic' | 'requested'; assistant?: ChatMessage };
  readonly notices: Array<{ type: 'task_notification'; content: string }>;
}

export async function loadDeepSeekHistory(client: DeepSeekReader, sessionId: string, throughSeq: number, hostPath: (path: string) => string = path => path): Promise<ChatMessage[]> {
  const records = await readJournalRecords(readDeepSeekJournal(client, sessionId, throughSeq));
  // Only records that read images take read slots: replay passes the rest without waiting, ahead of the reads.
  const recordImages = readInOrder(client, records.filter(readsImages), (reader, record) => readRecordImages(reader, sessionId, record));
  const messages: ChatMessage[] = [];
  const tools = new Map<string, ToolCallInfo>();
  const ensureAssistant = (record: DeepSeekRecord): ChatMessage => {
    const { reply, notices, scope } = turn;
    if (!reply.assistant) {
      reply.assistant = { id: `deepseek:${sessionId}:assistant:${record.seq}`, role: 'assistant', content: '', timestamp: record.time,
        contentBlocks: notices.splice(0), toolCalls: [], ...(reply.kind === 'automatic' ? { isAutomaticResponse: true } : {}),
        ...(scope.phase === 'open' ? { turnId: scope.turnId } : {}),
      };
      messages.push(reply.assistant);
    }
    return reply.assistant;
  };
  // The turn's output is emitted synchronously during replay of the current record.
  let current: DeepSeekRecord;
  const begin = (record?: DeepSeekRecord): ReplayTurn => ({
    scope: record ? {
      phase: 'open', startedAt: record.time,
      turnId: `deepseek:${sessionId}:turn:${typeof record.data.turn === 'number' ? record.data.turn : record.seq}`,
    } : { phase: 'unscoped' },
    reply: { kind: 'automatic' }, notices: [],
  });
  let turn = begin();
  for (const record of records) {
    if (!isReplayed(record)) continue;
    if (record.type === 'turn/start') {
      turn = begin(record);
      continue;
    }
    if (record.type === 'user/message') {
      const source = isRecord(record.data.source) ? record.data.source : {};
      if (isUserInput(record)) {
        turn.reply = { kind: 'requested' };
        const read = await recordImages(record);
        const images = read.kind === 'input' ? read.images : [];
        const sender = decodeSessionMessage(deepseekText(record.data.content));
        messages.push({ id: `deepseek:${sessionId}:user:${record.seq}`, role: 'user', timestamp: record.time,
          content: deepseekText(record.data.content), userMessageId: typeof record.data.id === 'string' ? record.data.id : undefined,
          ...(sender ? { sessionMessage: { from: sender.from, sessionId: sender.sessionId } } : {}),
          ...(images.length ? { images } : {}),
        });
      } else if (source.kind === 'tool-jobs' || source.kind === 'subagent-settled') {
        // A native turn may consume pending notices before its queued user input.
        // Keep them for the reply so hydration matches live requested-turn attribution.
        (turn.reply.assistant?.contentBlocks ?? turn.notices).push({ type: 'task_notification', content: deepseekText(record.data.content) });
      }
      continue;
    }
    if (record.type === 'turn/end') {
      const reason = isRecord(record.data.reason) ? record.data.reason.kind : undefined;
      // A stopped turn is interrupted, as live execution treats it: no completion timing or stats.
      const stopped = reason === 'aborted' || reason === 'cancelled';
      const failed = reason === 'error' || reason === 'blocked';
      // Unconsumed notices, or requested input stopped before any output, still end in a reply.
      if (turn.notices.length || (stopped && turn.reply.kind === 'requested')) ensureAssistant(record);
      const { assistant } = turn.reply;
      const turnId = turn.scope.phase === 'open' ? turn.scope.turnId : undefined;
      // Failed turns keep committed output, but live execution gives them no completed checkpoint.
      if (assistant && !failed) {
        assistant.assistantMessageId = encodeDeepSeekCheckpoint(record.seq);
        if (stopped) {
          assistant.isInterrupt = true;
        } else {
          assistant.completedAt = record.time;
          const durationMs = Math.max(0, record.time - (turn.scope.phase === 'open' ? turn.scope.startedAt : 0));
          assistant.durationSeconds = Math.floor(durationMs / 1000);
          assistant.turnStats = { outputTokens: turn.output?.outputTokens ?? 0, durationMs };
        }
      }
      if (stopped) {
        // Steers split a turn into replies, but cancellation settles all its foreground calls.
        for (const message of messages) {
          if (message.role !== 'assistant' || message.turnId !== turnId) continue;
          for (const tool of message.toolCalls ?? []) {
            if (tool.status === 'running') tool.status = 'error';
          }
        }
      }
      turn = begin();
      continue;
    }
    if (isOutputRecord(record)) {
      const read = await recordImages(record);
      current = record;
      turn.output ??= new DeepSeekOutput(event => applyOutput(ensureAssistant(current), tools, event), hostPath);
      turn.output.record(read.kind === 'output' ? read.record : record);
    }
  }
  if (turn.notices.length && records.length) ensureAssistant(records.at(-1)!);
  await hydrateChildren(client, sessionId, records, messages, hostPath);
  return messages;
}

function applyOutput(message: ChatMessage, tools: Map<string, ToolCallInfo>, event: DeepSeekOutputEvent): void {
  if (event.type === 'text_delta' || event.type === 'thinking_delta') {
    const type = event.type === 'text_delta' ? 'text' : 'thinking';
    const last = message.contentBlocks!.at(-1);
    if (last?.type === type) last.content += event.text;
    else message.contentBlocks!.push({ type, content: event.text });
    if (type === 'text') message.content += event.text;
  } else if (event.type === 'tool_started') {
    const tool: ToolCallInfo = { id: event.toolCallId, name: event.name, input: { ...event.input }, status: 'running', providerPayload: event.providerPayload };
    tools.set(tool.id, tool); message.toolCalls!.push(tool); message.contentBlocks!.push({ type: 'tool_use', toolId: tool.id });
  } else if (event.type === 'tool_completed' || event.type === 'tool_output') {
    const tool = tools.get(event.toolCallId);
    if (tool) {
      if (event.type === 'tool_completed') {
        tool.status = event.isError ? 'error' : 'completed'; tool.result = event.content;
        // A failed edit changed nothing; live turns likewise attach a diff only on success.
        if (!event.isError && isWriteEditTool(tool.name)) tool.diffData = resolveToolDiffData(event.resultDetails?.diff, tool);
        if (event.resultDetails?.resolvedAnswers) tool.resolvedAnswers = event.resultDetails.resolvedAnswers;
      }
      applyToolResultPresentation(tool, event.resultDetails);
    }

  } else if (event.type === 'context_compacted') {
    message.contentBlocks!.push({ type: 'context_compacted' });
  }
}


async function hydrateChildren(client: DeepSeekReader, root: string, records: DeepSeekRecord[], messages: ChatMessage[], hostPath: (path: string) => string): Promise<void> {
  const snapshots = new Map<string, SubagentInfo>();
  const tracker = new DeepSeekSubagents(info => snapshots.set(info.id, info), hostPath);
  const queue = [{ id: root, records, depth: 0 }];
  const seen = new Set([root]);
  while (queue.length) {
    const parent = queue.shift()!;
    for (const event of parent.records) tracker.parent(event as unknown as Record<string, unknown>);
    if (parent.depth >= 3) continue;
    const children: Array<{ childId: string; mode: 'continuable' | 'one-shot' }> = [];
    for (const event of parent.records) {
      const { childId, mode } = event.data;
      if (event.type !== 'subagent/catalog' || typeof childId !== 'string' || seen.has(childId) || (mode !== 'continuable' && mode !== 'one-shot')) continue;
      seen.add(childId);
      children.push({ childId, mode });
    }
    // Children are read concurrently, each serially, and adopted in catalog order.
    const loaded = await mapWithConcurrency(children, async ({ childId, mode }) => {
      try {
        const projection = await readDeepSeekProjection(client, childId);
        const childRecords = await readJournalRecords(readDeepSeekJournal(client, childId, projection.asOfSeq, { kind: 'subagent', childSessionId: childId, parentSessionId: parent.id, mode }));
        const materialized = [];
        for (const event of childRecords) materialized.push({ event: await materializeDeepSeekToolImages(client, childId, event) });
        return { childId, projection, childRecords, materialized };
      } catch {
        // Missing or unreadable child history does not make the parent's transcript unreadable.
        return null;
      }
    }, HISTORY_READ_CONCURRENCY);
    for (const child of loaded) {
      if (!child) continue;
      try {
        tracker.child(child.childId, { type: 'snapshot', records: child.materialized, cursor: child.projection.asOfSeq });
        queue.push({ id: child.childId, records: child.childRecords, depth: parent.depth + 1 });
      } catch {
        // As above: a child history the tracker rejects keeps the plain card.
      }
    }
  }
  const attach = (tools: ToolCallInfo[], depth: number): void => {
    if (depth > 3) return;
    for (const tool of tools) {
      const info = snapshots.get(tool.id);
      if (!info) continue;
      tool.subagent = info;
      attach(info.toolCalls, depth + 1);
    }
  };
  for (const message of messages) attach(message.toolCalls ?? [], 0);
}
