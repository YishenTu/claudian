import type { DatabaseSync } from 'node:sqlite';

import { createTurnStats, type TurnStats } from '@/core/types';

import { resolveAntigravityDatabasePath } from './AntigravityHistoryPaths';
import { integer, message, messages, stringField, timestamp } from './antigravityProtobuf';

// agy 1.5.29 steps.step_type and steps.status. SQLite is optional; transcripts survive native cleanup.
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;
const GENERIC = 132;
const DONE = 3;

function readDatabase<T>(root: string, sessionId: string, read: (db: DatabaseSync) => T): T | undefined {
  const file = resolveAntigravityDatabasePath(root, sessionId);
  if (!file) return undefined;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } catch {
    // Older Electron builds, missing databases and unknown schemas leave ACP and JSONL usable.
    return undefined;
  }
}

/** An error can be retried within the same prompt. Only the final stored step can confirm a failed reply. */
export function isAntigravityTerminalError(root: string, sessionId: string, reply: number): boolean {
  return readDatabase(root, sessionId, db => {
    const last = db.prepare('SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT 1').get();
    return last?.idx === reply && last.step_type === ERROR_MESSAGE && last.status === DONE;
  }) ?? false;
}

export function hasAntigravityCheckpoint(root: string, sessionId: string, after: number, before: number): boolean {
  if (before <= after + 1) return false;
  return readDatabase(root, sessionId, db => !!db.prepare(
    'SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? AND status = ? LIMIT 1',
  ).get(after, before, CHECKPOINT, DONE)) ?? false;
}

/** An ACP completion can omit tool output. Match the stored result by both native id and tool. */
export function readAntigravityToolOutput(
  root: string, sessionId: string, id: string, name: string,
): string | undefined {
  return readDatabase(root, sessionId, db => {
    const recent = db.prepare(`
      SELECT idx, metadata FROM steps WHERE step_type = ? AND status = ?
      AND idx > (SELECT MAX(idx) FROM steps WHERE step_type = ?) ORDER BY idx DESC
    `);
    for (const row of recent.iterate(GENERIC, DONE, USER_INPUT)) {
      if (!(row.metadata instanceof Uint8Array)) continue;
      const call = message(row.metadata, 4);
      if (stringField(call, 1) !== id || stringField(call, 2) !== name) continue;
      const payload = db.prepare('SELECT step_payload FROM steps WHERE idx = ?').get(row.idx)?.step_payload;
      return toolOutput(payload);
    }
    return undefined;
  });
}

interface TurnTiming {
  readonly promptStep: number;
  readonly completedAt: number;
  readonly durationMs: number;
  readonly firstOutputMs?: number;
  readonly reasoningTokens?: number;
}

function toolOutput(payload: unknown): string | undefined {
  return payload instanceof Uint8Array ? stringField(message(message(payload, 140), 2), 1) : undefined;
}

interface ResultCall {
  readonly id: string;
  /** JSON arguments the call ran with, stored only when a pre-tool hook rewrote the ones the transcript records. */
  readonly rewrittenArguments?: string;
  readonly background?: { name: string; output: string };
}

export interface AntigravitySessionSteps {
  readonly timings: ReadonlyMap<number, TurnTiming>;
  readonly plannerCalls: ReadonlyMap<number, readonly (string | undefined)[]>;
  readonly resultCalls: ReadonlyMap<number, ResultCall>;
}

/** ACP and JSONL both include reasoning in the output total. Some models do not report a breakdown. */
export function antigravityTurnStats(
  outputTokens: unknown, timing: TurnTiming | undefined, elapsed?: number, reasoning = timing?.reasoningTokens,
): TurnStats | undefined {
  const stats = createTurnStats(outputTokens, timing?.durationMs ?? elapsed);
  if (!stats) return undefined;
  if (reasoning !== undefined && Number.isSafeInteger(reasoning) && reasoning > 0 && reasoning <= stats.outputTokens) {
    stats.reasoningTokens = reasoning;
  }
  if (timing?.firstOutputMs !== undefined && timing.firstOutputMs >= 0 && timing.firstOutputMs <= stats.durationMs) {
    stats.firstOutputMs = timing.firstOutputMs;
  }
  return stats;
}

type TimingState =
  | { phase: 'idle' }
  | { phase: 'waiting'; step: number; start: number }
  | { phase: 'measuring'; step: number; start: number; firstOutput: number | undefined; reasoning: number | undefined };

/** Resolve the prompt behind a streamed reply without reading tool payloads or earlier turns. */
export function readAntigravityTurnTiming(root: string, sessionId: string, reply: number): TurnTiming | undefined {
  return readDatabase(root, sessionId, db => {
    const prompt = db.prepare('SELECT idx FROM steps WHERE idx < ? AND step_type = ? ORDER BY idx DESC LIMIT 1').get(reply, USER_INPUT);
    if (typeof prompt?.idx !== 'number') return undefined;
    return readSteps(db, prompt.idx, reply).timings.get(reply);
  });
}

/** Read only this transcript segment. Fork databases also contain inherited steps. */
export function readAntigravitySessionSteps(
  root: string, sessionId: string, first: number | undefined, last: number | undefined, toolSteps: ReadonlySet<number>,
): AntigravitySessionSteps | undefined {
  if (first === undefined || last === undefined || first >= last) return undefined;
  return readDatabase(root, sessionId, db => readSteps(db, first, last, toolSteps));
}

function readSteps(db: DatabaseSync, first: number, last: number, toolSteps?: ReadonlySet<number>): AntigravitySessionSteps {
  const timings = new Map<number, TurnTiming>();
  const plannerCalls = new Map<number, (string | undefined)[]>();
  const resultCalls = new Map<number, ResultCall>();
  const payload = toolSteps?.size ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?') : undefined;
  const query = db.prepare(`
    SELECT idx, step_type, status, metadata FROM steps WHERE idx BETWEEN ? AND ? AND step_type IN (?, ?, ?) ORDER BY idx
  `);
  let state: TimingState = { phase: 'idle' };
  for (const { idx, step_type: type, status, metadata } of query.iterate(first, last, USER_INPUT, PLANNER_RESPONSE, payload ? GENERIC : null)) {
    if (typeof idx !== 'number') continue;
    const bytes = metadata instanceof Uint8Array ? metadata : undefined;
    if (type === USER_INPUT) {
      const start = bytes && timestamp(bytes, 1);
      state = start === undefined ? { phase: 'idle' } : { phase: 'waiting', step: idx, start };
      continue;
    }
    if (type === GENERIC) {
      const call = message(bytes, 4);
      const id = stringField(call, 1);
      if (!id) continue;
      // agy rewrites command and workflow launches with the eventual output.
      const name = status === DONE && toolSteps?.has(idx) ? stringField(call, 2) : undefined;
      const output = name === 'run_command' || name === 'run_workflow'
        ? toolOutput(payload?.get(idx)?.step_payload) : undefined;
      resultCalls.set(idx, {
        id,
        background: name && output ? { name, output } : undefined,
        rewrittenArguments: stringField(message(bytes, 29), 3),
      });
      continue;
    }
    if (toolSteps?.has(idx)) {
      const data = payload?.get(idx)?.step_payload;
      if (data instanceof Uint8Array) {
        const ids = Array.from(messages(message(data, 20), 7), call => stringField(call, 1));
        const known = ids.filter(id => id !== undefined);
        if (new Set(known).size === known.length) plannerCalls.set(idx, ids);
      }
    }
    // A missing timestamp on the first call stays unknown even when later calls report one.
    if (state.phase === 'idle') continue;
    if (state.phase === 'waiting') {
      state = { phase: 'measuring', step: state.step, start: state.start, firstOutput: bytes && timestamp(bytes, 6), reasoning: 0 };
    }
    const usage = message(bytes, 9);
    state.reasoning = usage && state.reasoning !== undefined ? state.reasoning + (integer(usage, 9) ?? 0) : undefined;
    const end = bytes && timestamp(bytes, 8);
    if (end !== undefined && end > state.start) {
      timings.set(idx, {
        promptStep: state.step, completedAt: end, durationMs: end - state.start,
        firstOutputMs: state.firstOutput === undefined ? undefined : state.firstOutput - state.start,
        reasoningTokens: state.reasoning,
      });
    }
  }
  return { timings, plannerCalls, resultCalls };
}
