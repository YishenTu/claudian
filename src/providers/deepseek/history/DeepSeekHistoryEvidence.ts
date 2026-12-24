import type { ProviderNativeHistoryChange, ProviderNativeHistoryCheck } from '@/core/execution';
import { isRecord } from '@/utils/plainData';

import type { DeepSeekReader } from '../remote/DeepSeekRemoteClient';
import { type DeepSeekRecord, readDeepSeekJournal } from './DeepSeekJournal';

const MAX_RECORDS = 4096;
const CONTEXT = new Set(['runtime-context', 'skill-catalog', 'time-context', 'ptc-mode']);
const TURN_EVENTS = new Set(['step/start', 'step/end', 'system/message', 'request/header', 'request/context',
  'assistant/message', 'tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'subagent/catalog']);

export function deepSeekRevision(home: string, session: string, seq: number): string {
  return JSON.stringify([home, session, seq]);
}

/** The Host can accept other clients. Only IDs from our admissions and their owned tools survive a turn. */
export class DeepSeekHistoryEvidence {
  private readonly requests = new Set<string>();
  private readonly jobs = new Map<string, string>();
  private readonly children = new Set<string>();

  submitted(id: string): void {
    this.requests.add(id);
    if (this.requests.size > MAX_RECORDS) this.requests.delete(this.requests.values().next().value!);
  }

  /** Record jobs from a claimed request or a turn proved by the fixed-cut journal. */
  registered(data: Record<string, unknown>): void {
    if (typeof data.jobId !== 'string' || !isRecord(data.toolCall) || typeof data.toolCall.callId !== 'string') return;
    this.jobs.set(data.jobId, data.toolCall.callId);
    if (this.jobs.size > MAX_RECORDS) this.jobs.delete(this.jobs.keys().next().value!);
  }

  check(reader: DeepSeekReader, home: string, session: string, isCurrent: () => boolean, ownsChild: (id: string) => boolean): ProviderNativeHistoryCheck {
    const cursor = (revision: string) => {
      const [store, id, seq] = JSON.parse(revision) as unknown[];
      if (store !== home || id !== session || !Number.isSafeInteger(seq)) throw new Error('DeepSeek history binding changed.');
      return seq as number;
    };
    return {
      isCurrent,
      classify: async (previous, current, _write, signal) => {
        const from = cursor(previous);
        const to = cursor(current);
        if (to < from) return 'external';
        if (to - from > MAX_RECORDS) return 'unknown';
        const records: DeepSeekRecord[] = [];
        const client: DeepSeekReader = { call: (method, args) => {
          if (!isCurrent()) throw new Error('DeepSeek session changed during history lookup.');
          return reader.call(method, args, { signal });
        } };
        for await (const page of readDeepSeekJournal(client, session, to)) {
          if (!isCurrent()) throw new Error('DeepSeek session changed during history lookup.');
          records.unshift(...page.filter(record => record.seq > from));
          if (records.length > MAX_RECORDS) return 'unknown';
          if (!page.length || page[0].seq <= from + 1) break;
        }
        return this.inspect(records, from, to, ownsChild);
      },
      dispose() {},
    };
  }

  private inspect(records: DeepSeekRecord[], from: number, to: number, ownsChild: (id: string) => boolean): ProviderNativeHistoryChange {
    let unknown = records.length !== to - from;
    let turn: { id: unknown; owned: boolean } | undefined;
    // Foreground jobs settle before their tool result. Background jobs settle after it
    // and stay in the range until the corresponding notice, which omits the job ID.
    const settled = new Map<string, string>();
    const origin = (source: Record<string, unknown>) => {
      if (source.kind === 'user') return typeof source.rpcId === 'string' && this.requests.has(source.rpcId);
      if (source.kind === 'subagent-settled') return typeof source.senderSessionId === 'string'
        && (this.children.has(source.senderSessionId) || ownsChild(source.senderSessionId));
      if (source.kind === 'tool-jobs' && settled.size) return true;
      return undefined;
    };
    for (const [index, { type, data, seq, surfaceOp }] of records.entries()) {
      if (seq !== from + index + 1 || (surfaceOp && surfaceOp !== 'append')) unknown = true;
      if (type === 'session/title' || type === 'session/title-llm-request') continue;
      if (type === 'turn/start') {
        if (turn || typeof data.turn !== 'number') unknown = true;
        turn = { id: data.turn, owned: false };
      } else if (type === 'agent/inbox/spliced') {
        for (const item of Array.isArray(data.inserted) ? data.inserted : []) {
          const source = isRecord(item) && isRecord(item.source) ? item.source : {};
          const local = origin(source);
          if (local === false) return 'external';
          if (local === undefined) unknown = true;
        }
      } else if (type === 'user/message') {
        const source = isRecord(data.source) ? data.source : {};
        const local = origin(source);
        if (local === false) return 'external';
        if (local === undefined) {
          if (!CONTEXT.has(String(source.kind)) || !turn) unknown = true;
          continue;
        }
        if (source.kind === 'tool-jobs') settled.delete(settled.keys().next().value!);
        if (turn) turn.owned = true;
        else unknown = true;
      } else if (type === 'job/registered' || type === 'job/settled') {
        if (!unknown && turn?.owned && type === 'job/registered') this.registered(data);
        if (typeof data.jobId !== 'string') { unknown = true; continue; }
        const call = this.jobs.get(data.jobId);
        if (!call || !isRecord(data.toolCall) || call !== data.toolCall.callId) return 'external';
        if (type === 'job/settled') settled.set(data.jobId, call);
      } else if (type === 'turn/end' || TURN_EVENTS.has(type)) {
        if (!turn || (data.turn !== undefined && data.turn !== turn.id)) {
          if (!unknown) return 'external';
        }
        // Children launched by automatic replies have no requested execution to inherit.
        if (!unknown && turn?.owned && type === 'subagent/catalog' && typeof data.childId === 'string' && !ownsChild(data.childId)) {
          this.children.add(data.childId);
          if (this.children.size > MAX_RECORDS) this.children.delete(this.children.values().next().value!);
        }
        if (type === 'tool/result' && isRecord(data.message)) {
          for (const [job, call] of settled) if (call === data.message.toolCallId) settled.delete(job);
        }
        if (type === 'turn/end') {
          if (!turn?.owned) unknown = true;
          turn = undefined;
        }
      } else unknown = true;
    }
    if (unknown || (turn && !turn.owned && !settled.size)) return 'unknown';
    return turn || settled.size ? 'pending' : 'local';
  }
}
