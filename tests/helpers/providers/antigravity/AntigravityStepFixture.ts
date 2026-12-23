import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push(128 + value % 128);
    value = Math.floor(value / 128);
  }
  return [...bytes, value];
}

function timestamp(number: number, ms: number): number[] {
  return field(number, [8, ...varint(Math.floor(ms / 1000)), 16, ...varint((ms % 1000) * 1_000_000)]);
}

function field(number: number, body: number[] | string): number[] {
  const bytes = typeof body === 'string' ? [...Buffer.from(body)] : body;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
}

interface Step {
  index: number;
  type: number;
  metadata?: number[];
  payload?: number[];
  status?: number;
}

/** Captured agy 1.5.29 wire paths, with unused fields omitted. */
export function planner(index: number, ids: readonly string[], metadata?: number[]): Step {
  return { index, type: 15, metadata, payload: field(20, ids.flatMap(id => field(7, field(1, id)))) };
}

/** `rewritten` holds the arguments a pre-tool hook replaced; agy 1.6.2 stores that second call only when one did. */
export function resultStep(index: number, id: string, name: string, output: string, rewritten?: Record<string, unknown>): Step {
  const call = [...field(1, id), ...field(2, name)];
  return { index, type: 132, metadata: [...field(4, call), ...(rewritten ? field(29, [...call, ...field(3, JSON.stringify(rewritten))]) : [])],
    payload: field(140, field(2, field(1, output))) };
}

export async function installAntigravitySteps(root: string, sessionId: string, steps: Step[]): Promise<void> {
  const directory = path.join(root, 'conversations');
  await fs.mkdir(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, sessionId + '.db'));
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
    for (const step of steps) {
      insert.run(step.index, step.type, step.status ?? 3, Buffer.from(step.metadata ?? []), Buffer.from(step.payload ?? []));
    }
  } finally {
    db.close();
  }
}

export function promptStep(index: number, start: number): Step {
  return { index, type: 14, metadata: timestamp(1, start) };
}

export function timedReply(index: number, firstOutput: number | null, end: number | null, reasoning?: number): Step {
  return planner(index, [], [
    ...(firstOutput === null ? [] : timestamp(6, firstOutput)),
    ...(end === null ? [66, 12, 8] : timestamp(8, end)),
    ...(reasoning ? field(9, [72, ...varint(reasoning)]) : []),
  ]);
}
