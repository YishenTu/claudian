import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { extractUserDisplayContent } from '@/core/prompt/promptContext';
import type { ChatMessage, ContentBlock, ToolCallInfo } from '@/core/types';

import { normalizeKiroToolInput, normalizeKiroToolName } from '../normalization/kiroToolNormalization';

/**
 * kiro-cli 3.9.0 saves each session as `~/.kiro/sessions/<workspace folder>/<session id>/messages.jsonl`.
 * The workspace folder name is derived from the workspace path in an undocumented way, so a session is
 * found by its id alone.
 */
const TRANSCRIPT_FILE = 'messages.jsonl';

export function resolveKiroSessionsRoot(environment: NodeJS.ProcessEnv): string {
  return path.join(environment.HOME || os.homedir(), '.kiro', 'sessions');
}

/** A session id names one folder; anything that could address another path is not one. */
function isSessionFolderName(sessionId: string): boolean {
  return sessionId !== '' && sessionId !== '.' && sessionId !== '..' && path.basename(sessionId) === sessionId
    && !sessionId.includes('/') && !sessionId.includes('\\');
}

async function findKiroTranscript(sessionsRoot: string, sessionId: string): Promise<string | null> {
  if (!isSessionFolderName(sessionId)) return null;
  let workspaceFolders: string[];
  try {
    workspaceFolders = await fs.readdir(sessionsRoot);
  } catch {
    return null;
  }
  for (const folder of workspaceFolders) {
    const candidate = path.join(sessionsRoot, folder, sessionId, TRANSCRIPT_FILE);
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
      // Not in this workspace folder.
    }
  }
  return null;
}

/** Reads a session's saved messages; null when kiro-cli has no readable transcript for it. */
export async function loadKiroHistory(sessionsRoot: string, sessionId: string): Promise<ChatMessage[] | null> {
  const transcript = await findKiroTranscript(sessionsRoot, sessionId);
  if (!transcript) return null;
  try {
    return parseKiroTranscript(await fs.readFile(transcript, 'utf8'));
  } catch {
    return null;
  }
}

interface AssistantReply {
  readonly id: string;
  readonly timestamp: number;
  readonly blocks: ContentBlock[];
  readonly texts: string[];
  readonly tools: Map<string, ToolCallInfo>;
  turnId?: string;
  completedAt?: number;
  durationSeconds?: number;
  interrupted?: boolean;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readTimestamp(value: unknown, fallback: number): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toolResultStatus(payload: Record<string, unknown>): ToolCallInfo['status'] {
  if (payload.status === 'denied') return 'blocked';
  return payload.success === false || payload.status === 'failed' ? 'error' : 'completed';
}

function finishReply(reply: AssistantReply): ChatMessage | null {
  if (reply.blocks.length === 0) return null;
  const toolCalls = [...reply.tools.values()].map(tool => (
    // A turn that ended while a tool ran never records the tool's result.
    tool.status === 'running' && reply.completedAt !== undefined ? { ...tool, status: 'error' as const } : tool
  ));
  return {
    id: reply.id,
    role: 'assistant',
    content: reply.texts.join('\n\n'),
    timestamp: reply.timestamp,
    contentBlocks: reply.blocks,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(reply.turnId ? { turnId: reply.turnId } : {}),
    ...(reply.completedAt !== undefined ? { completedAt: reply.completedAt } : {}),
    ...(reply.durationSeconds !== undefined ? { durationSeconds: reply.durationSeconds } : {}),
    ...(reply.interrupted ? { isInterrupt: true } : {}),
  };
}

/**
 * Projects kiro-cli's transcript into chat messages: each user prompt, then one assistant reply holding the
 * reasoning, text and tool calls that followed it. Bookkeeping entries (approvals, metadata, steering, notes,
 * compaction summaries, subagent markers) are not part of the visible conversation.
 */
export function parseKiroTranscript(content: string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let reply: AssistantReply | null = null;
  let lastTimestamp = 0;

  const flush = (): void => {
    const message = reply && finishReply(reply);
    if (message) messages.push(message);
    reply = null;
  };

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = readRecord(JSON.parse(line));
    } catch {
      continue;
    }
    const payload = readRecord(entry?.payload);
    if (!entry || !payload) continue;
    const id = readString(entry.id) ?? `kiro-entry-${messages.length}`;
    const timestamp = readTimestamp(entry.timestamp, lastTimestamp);
    lastTimestamp = timestamp;

    switch (payload.type) {
      case 'user': {
        const text = readString(payload.content);
        if (text === undefined) break;
        flush();
        const displayContent = extractUserDisplayContent(text);
        messages.push({
          id,
          role: 'user',
          content: text,
          timestamp,
          ...(displayContent !== undefined ? { displayContent } : {}),
        });
        reply = { id: `${id}-reply`, timestamp, blocks: [], texts: [], tools: new Map() };
        break;
      }
      case 'assistant': {
        const text = readString(payload.content)?.trim();
        if (!reply || !text) break;
        reply.turnId ??= readString(payload.turnId);
        if (payload.operationType === 'Say') {
          reply.blocks.push({ type: 'text', content: text });
          reply.texts.push(text);
        } else if (payload.operationType === 'Reasoning' && text !== '...') {
          // kiro-cli stores encrypted reasoning as a bare ellipsis; only readable reasoning is shown.
          reply.blocks.push({ type: 'thinking', content: text });
        }
        break;
      }
      case 'tool_call': {
        const toolId = readString(payload.toolCallId);
        if (!reply || !toolId) break;
        const rawName = readString(payload.toolName);
        const input = readRecord(payload.args) ?? {};
        reply.turnId ??= readString(payload.turnId);
        reply.tools.set(toolId, {
          id: toolId,
          name: normalizeKiroToolName(rawName, input),
          input: normalizeKiroToolInput(rawName, input),
          status: 'running',
        });
        reply.blocks.push({ type: 'tool_use', toolId });
        break;
      }
      case 'tool_result': {
        const tool = reply?.tools.get(readString(payload.toolCallId) ?? '');
        if (!tool) break;
        tool.status = toolResultStatus(payload);
        const result = readString(payload.content);
        if (result !== undefined) tool.result = result;
        break;
      }
      case 'usage_summary': {
        if (reply && typeof payload.elapsedTime === 'number') reply.durationSeconds = payload.elapsedTime / 1000;
        break;
      }
      case 'turn_end': {
        if (!reply) break;
        reply.turnId ??= readString(payload.turnId);
        reply.completedAt = timestamp;
        if (payload.stopReason === 'cancelled') reply.interrupted = true;
        break;
      }
      default:
        break;
    }
  }
  flush();
  return messages;
}
