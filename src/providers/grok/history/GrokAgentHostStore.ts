import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import { type ChatMessage, createTurnStats, isTokenCount } from '@/core/types';

import type { GrokHistoryEnvironment } from './GrokHistoryEnvironment';
import { resolveGrokSessionHome } from './GrokSessionStore';

/**
 * Grok Build unified's own directory of a session, `<GROK_HOME>/agent-host/sessions/<id>`, as a host path; null
 * when it has none.
 */
export async function resolveGrokAgentHostSessionDirectory(
  sessionId: string,
  context: GrokHistoryEnvironment,
): Promise<string | null> {
  const directory = agentHostDirectory(sessionId, context);
  if (!directory) return null;
  try {
    return (await fsp.stat(path.join(directory, 'meta.json'))).isFile() ? directory : null;
  } catch {
    return null;
  }
}

function agentHostDirectory(sessionId: string, context: GrokHistoryEnvironment): string | null {
  if (!/^[\w.-]+$/u.test(sessionId) || sessionId === '.' || sessionId === '..') return null;
  const home = resolveGrokSessionHome(context.environment, context.hostPlatform, context.target);
  if (!home) return null;
  if (context.target?.method === 'wsl') {
    return context.target.distroName
      ? createExecutionPathMapper(context.target).toHostPath(path.posix.join(home, 'agent-host', 'sessions', sessionId))
      : null;
  }
  return (context.hostPlatform === 'win32' ? path.win32 : path).join(home, 'agent-host', 'sessions', sessionId);
}

// The same session id can exist in different GROK_HOME directories.
function revisionPrefix(directory: string): string {
  return `agent-host:${JSON.stringify(directory)}:`;
}

export function isGrokAgentHostRevision(revision: string, sessionId: string, context: GrokHistoryEnvironment): boolean {
  const directory = agentHostDirectory(sessionId, context);
  return !!directory && revision.startsWith(revisionPrefix(directory));
}

/**
 * A load preserves the root. One turn can change it several times, including after the prompt response.
 * A rewind changes it only at the next turn, when Grok applies the rewind.
 */
export async function readGrokAgentHostRevision(sessionDirectory: string): Promise<string | null> {
  const revision = (await readMeta(sessionDirectory))?.latestRootBlobIdHex;
  return typeof revision === 'string' && revision ? revisionPrefix(sessionDirectory) + revision : null;
}

/** The folder the session works in, as Grok's target sees it. */
export async function readGrokAgentHostWorkspace(sessionDirectory: string): Promise<string | null> {
  const workspaces = (await readMeta(sessionDirectory))?.workspacePaths;
  const workspace: unknown = Array.isArray(workspaces) ? workspaces[0] : undefined;
  return typeof workspace === 'string' && workspace ? workspace : null;
}

/** One turn of the session's main agent: when it ended, and what the agent wrote in it. */
export interface GrokAgentHostTurnUsage {
  readonly endedAt: number;
  readonly outputTokens: number;
}

/**
 * The main agent's turns from the session's `usage.json`, by end; `usage:` records are a subagent's calls or a stopped
 * turn's. Null unless every turn reads: one left out would merge two turns' figures.
 */
export async function readGrokAgentHostTurnUsage(sessionDirectory: string): Promise<GrokAgentHostTurnUsage[] | null> {
  let turns: unknown;
  try {
    turns = (JSON.parse(await fsp.readFile(path.join(sessionDirectory, 'usage.json'), 'utf8')) as { turns?: unknown } | null)?.turns;
  } catch {
    return null;
  }
  if (!Array.isArray(turns)) return null;
  const usage: GrokAgentHostTurnUsage[] = [];
  for (const turn of turns as ({ endedAt?: unknown; outputTokens?: unknown; turnId?: unknown } | null)[]) {
    if (typeof turn?.turnId === 'string' && turn.turnId.startsWith('usage:')) continue;
    const endedAt = typeof turn?.endedAt === 'string' ? Date.parse(turn.endedAt) : Number.NaN;
    if (!Number.isFinite(endedAt) || !isTokenCount(turn?.outputTokens)) return null;
    usage.push({ endedAt, outputTokens: turn.outputTokens });
  }
  return usage.sort((left, right) => left.endedAt - right.endedAt);
}

/**
 * Gives a restored reply the speed of the Grok turn it ended, as it showed live: the turn's output over its end less
 * its first prompt's replayed time. A turn holds the prompts after the previous turn's end (a steer joins its
 * prompt's turn); its last reply shows the figure, unless it is Grok's own turn or wrote nothing (a stopped one).
 * Turns a rewind dropped, or a fork copied from its source, hold no prompt.
 */
export function attachGrokTurnStats(messages: readonly ChatMessage[], turns: readonly GrokAgentHostTurnUsage[]): void {
  let group: { automatic: boolean; reply?: ChatMessage; startedAt: number; turn: GrokAgentHostTurnUsage | undefined } | null = null;
  const settle = (): void => {
    if (!group?.reply || !group.turn || group.automatic || group.turn.outputTokens === 0) return;
    const turnStats = createTurnStats(group.turn.outputTokens, group.turn.endedAt - group.startedAt);
    if (turnStats) group.reply.turnStats = turnStats;
  };
  for (const message of messages) {
    const automatic = message.role === 'assistant' && message.isAutomaticResponse === true;
    if (message.role === 'user' || automatic) {
      // A prompt without its replayed time belongs to no turn.
      const turn = message.timestamp > 0 ? turns.find(item => item.endedAt >= message.timestamp) : undefined;
      if (group?.turn && group.turn === turn) {
        group.automatic = automatic;
      } else {
        settle();
        group = { automatic, startedAt: message.timestamp, turn };
      }
    }
    if (group && message.role === 'assistant' && message.assistantMessageId) group.reply = message;
  }
  settle();
}

async function readMeta(sessionDirectory: string): Promise<Record<string, unknown> | null> {
  try {
    const meta = JSON.parse(await fsp.readFile(path.join(sessionDirectory, 'meta.json'), 'utf8')) as unknown;
    return meta && typeof meta === 'object' ? meta as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
