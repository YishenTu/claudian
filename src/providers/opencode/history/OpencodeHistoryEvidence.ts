import { createHash } from 'node:crypto';

import type { ProviderNativeHistoryChange, ProviderNativeHistoryCheck } from '@/core/execution';
import { isRecord } from '@/utils/plainData';

import { readOpencodeHTTPMessagesBackward } from '../http/OpencodeHTTPHistory';
import type { OpencodeServerLease } from '../http/OpencodeServerService';

const WINDOW = 16;
const MAX_ROWS = 1024;

type ObservedKind = 'user' | 'assistant' | 'job' | 'report';
interface Row { id: string; type: string; digest: string; job?: string }
interface Revision {
  database: string | null;
  session: string;
  idle: unknown;
  title: string;
  revert: string;
  rows: Row[];
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('base64url');
}

function reportedJob(metadata: unknown): string | undefined {
  if (!isRecord(metadata)) return;
  if (metadata.source === 'shell' && typeof metadata.shellID === 'string'
    && (metadata.jobID === undefined || metadata.jobID === metadata.shellID)) return metadata.shellID;
  if (metadata.source === 'subagent' && typeof metadata.childID === 'string') return metadata.childID;
}

function identify(message: Record<string, unknown>): Row {
  const { id, type } = message;
  if (typeof id !== 'string' || typeof type !== 'string') throw new Error('Missing OpenCode message identity.');
  return { id, type, digest: digest(message), job: type === 'synthetic' ? reportedJob(message.metadata) : undefined };
}

/** Rows stream in place. Keep a small overlap so renames cannot hide edits behind an unchanged idle marker. */
export async function readOpencodeRevision(client: OpencodeServerLease, session: string): Promise<string | null> {
  const route = `/api/session/${encodeURIComponent(session)}`;
  const [info, page] = await Promise.all([client.request(route), client.request(`${route}/message?order=desc&limit=${WINDOW}`)]);
  if (!isRecord(info) || !isRecord(info.data) || !isRecord(info.data.time)
    || !isRecord(page) || !Array.isArray(page.data) || !page.data.every(isRecord)) return null;
  const { time, title, revert } = info.data;
  return JSON.stringify({
    database: client.databasePath, session, updated: time.updated, idle: time.idle,
    title: digest(title), revert: digest(revert), rows: page.data.map(identify),
  });
}

/** IDs are scoped to the kernel that submitted the input or observed the native step. */
export class OpencodeHistoryEvidence {
  private readonly ids = new Map<string, ObservedKind>();
  // A shared server also announces other clients' runs. Only delivered inputs establish the origin.
  private ownedRun = false;

  remember(id: string, kind: ObservedKind): void {
    this.ids.set(id, kind);
    if (this.ids.size > MAX_ROWS * 2) this.ids.delete(this.ids.keys().next().value!);
  }

  started(): void { this.ownedRun = false; }

  enqueued(id: string, payload: unknown): void {
    const job = isRecord(payload) && reportedJob(payload.metadata);
    if (job && this.ids.get(job) === 'job') this.remember(id, 'report');
  }

  delivered(id: string): void {
    const kind = this.ids.get(id);
    this.ownedRun = kind === 'user' || kind === 'report';
  }

  launched(job: string): void {
    if (this.ownedRun) this.remember(job, 'job');
  }

  check(client: OpencodeServerLease, session: string, isCurrent: () => boolean): ProviderNativeHistoryCheck {
    return {
      isCurrent,
      classify: async (previous, current, write, signal) => {
        const before = JSON.parse(previous) as Revision;
        const after = JSON.parse(current) as Revision;
        if (!isCurrent() || [before, after].some(r => r.session !== session || r.database !== client.databasePath)) {
          throw new Error('OpenCode history binding changed.');
        }
        if (write?.kind === 'rewind') return 'unknown';
        if (before.revert !== after.revert) return 'external';
        const anchor = before.rows[0];
        let rows = after.rows;
        if (rows.length >= WINDOW && !rows.some(row => row.id === anchor?.id)) {
          // No fixed-cut endpoint. Start at the sampled head even if another turn has arrived since.
          rows = [];
          let count = 0;
          const reader = { request: <T>(route: string) => client.request<T>(route, { signal }) };
          for await (const message of readOpencodeHTTPMessagesBackward(reader, session)) {
            if (!isCurrent()) throw new Error('OpenCode server changed during history lookup.');
            if (++count > MAX_ROWS) return 'unknown';
            if (!rows.length && message.id !== after.rows[0].id) continue;
            const row = identify(message);
            if (rows.length < after.rows.length && after.rows[rows.length].digest !== row.digest) return 'external';
            rows.push(row);
            if (row.id === anchor?.id) break;
          }
          if (!rows.length) return 'external';
        }
        const end = anchor ? rows.findIndex(row => row.id === anchor.id) : rows.length;
        if (end < 0 || rows.slice(end).some((row, i) => row.digest !== before.rows[i]?.digest)) return 'external';
        if (end === 0) {
          if (before.rows.length !== rows.length || before.idle !== after.idle) return 'external';
          if (before.title !== after.title) return 'local';
          // A command can update session metadata without writing a message.
          return write?.kind === 'turn' ? 'unknown' : 'external';
        }
        return this.inspect(rows.slice(0, end).reverse());
      },
      dispose() {},
    };
  }

  private inspect(rows: Row[]): ProviderNativeHistoryChange {
    let origin: 'user' | 'job' | undefined;
    let unknown = false;
    let pendingReport = false;
    let missingStep = false;
    for (const row of rows) {
      switch (row.type) {
        case 'user':
          if (this.ids.get(row.id) !== 'user') return 'external';
          origin = 'user';
          break;
        case 'synthetic':
          if (!row.job || this.ids.get(row.job) !== 'job') return 'external';
          origin = 'job';
          pendingReport = true;
          break;
        case 'assistant':
          if (!origin) return 'external';
          if (this.ids.get(row.id) !== 'assistant') {
            if (origin !== 'job') return 'external';
            missingStep = true;
          } else {
            // Step starts arrive in order. A later observed step rules out event lag for the earlier one.
            if (missingStep) return 'external';
            pendingReport = false;
          }
          break;
        case 'idle':
          if (!origin) unknown = true;
          origin = undefined;
          break;
        case 'model-switched': break;
        default: unknown = true;
      }
    }
    if (unknown) return 'unknown';
    return pendingReport || missingStep ? 'pending' : 'local';
  }
}
