import type { SDKNativeMessage } from './sdkHistoryTypes';

export type SDKCheckpointPolicy = 'latest-branch' | 'exact';

/**
 * The conversation Claude Code rebuilds from a session file: its `getSessionMessages` (relinked parent chain from
 * the latest leaf, the rest of each kept API response, prompts queued after the last reply). A resume point cuts
 * that conversation where it is, as the CLI's `resumeSessionAt` does; an exact checkpoint rebuilds the file up to
 * its target, as a fork does.
 *
 * Deliberate differences, all for display:
 * - A compact boundary that links back to earlier history is followed back rather than relinked, so pre-compaction
 *   turns show and the records the compaction preserved stay where they were written.
 * - A record without an id stays after the record written before it when the records around it are kept, or when
 *   it is written before the first or after the last record and that record is kept.
 * - Records between the last message and the latest leaf (snapshots, turn records) are kept after it.
 * - A conversation record without a `parentUuid` field (Claude Code always writes one) follows the record written
 *   before it, and one hung off a `progress` record (older Claude Code wrote the next prompt there, beside the
 *   turn's last records) follows the last other record written before it.
 * - A resume point off the latest conversation shows that conversation; a file whose leaves reach no message shows
 *   every record.
 */
export function filterActiveBranch(
  entries: SDKNativeMessage[],
  resumeAtMessageId?: string,
  checkpointPolicy: SDKCheckpointPolicy = 'latest-branch',
): SDKNativeMessage[] {
  // A record written twice keeps its first copy, whose turn its turn records name.
  const records = new Map<string, SDKNativeMessage>();
  for (const entry of entries) if (entry.uuid && !records.has(entry.uuid)) records.set(entry.uuid, entry);

  let conversation: SDKNativeMessage[];
  if (checkpointPolicy === 'exact' && resumeAtMessageId) {
    if (!records.has(resumeAtMessageId)) return [];
    const scope = new Map<string, SDKNativeMessage>();
    for (const [uuid, record] of records) {
      scope.set(uuid, record);
      if (uuid === resumeAtMessageId) break;
    }
    const graph = new SessionGraph(scope);
    conversation = graph.recoverResponses(graph.chainFrom(scope.get(resumeAtMessageId)!));
  } else {
    const graph = new SessionGraph(records);
    const latest = graph.latest();
    if (!latest) return entries.filter(entry => entry.type !== 'progress');
    const rebuilt = graph.recoverResponses(graph.chainFrom(latest.leaf));
    const at = resumeAtMessageId ? rebuilt.findIndex(record => record.uuid === resumeAtMessageId) : -1;
    if (at >= 0) {
      conversation = rebuilt.slice(0, at + 1);
    } else {
      const queued = graph.queuedAfter(latest.leaf, rebuilt);
      const shown = new Set([...rebuilt, ...queued]);
      conversation = [...rebuilt, ...latest.trail.filter(record => !shown.has(record)), ...queued];
    }
  }

  return withRecordsWithoutIds(entries, conversation.filter(record => record.type !== 'progress'));
}

class SessionGraph {
  private readonly parents: Map<string, string | null | undefined>;
  private readonly order = new Map<string, number>();

  constructor(private readonly records: Map<string, SDKNativeMessage>) {
    for (const uuid of records.keys()) this.order.set(uuid, this.order.size);
    this.parents = relinkCompactions(records);
  }

  private parentOf(record: SDKNativeMessage): SDKNativeMessage | undefined {
    const parent = this.parents.get(record.uuid!)
      ?? (isCompactBoundary(record) ? record.logicalParentUuid : undefined);
    return parent ? this.records.get(parent) : undefined;
  }

  /** Claude Code's latest leaf: the last message reached from the newest childless record, and the records walked. */
  latest(): { leaf: SDKNativeMessage; trail: SDKNativeMessage[] } | undefined {
    const candidate = (record: SDKNativeMessage) => !record.isSidechain && !record.teamName && record.type !== 'progress'
      && !(record.type === 'attachment' && record.attachment?.type === 'fork_briefing');
    const withChildren = new Set<string>();
    for (const record of this.records.values()) {
      const parent = this.parentOf(record);
      if (parent && candidate(record)) withChildren.add(parent.uuid!);
    }
    const walked = new Set<string>();
    const leaves = [...this.records.values()].filter(record => candidate(record) && !withChildren.has(record.uuid!)).reverse();
    for (const start of leaves) {
      const trail: SDKNativeMessage[] = [];
      const seen = new Set<string>();
      for (let record: SDKNativeMessage | undefined = start; record && !walked.has(record.uuid!) && !seen.has(record.uuid!); record = this.parentOf(record)) {
        if (isMessage(record)) return { leaf: record, trail: trail.reverse() };
        seen.add(record.uuid!);
        trail.push(record);
      }
      for (const uuid of seen) walked.add(uuid);
    }
    return undefined;
  }

  chainFrom(leaf: SDKNativeMessage): SDKNativeMessage[] {
    const chain: SDKNativeMessage[] = [];
    const seen = new Set<string>();
    for (let record: SDKNativeMessage | undefined = leaf; record && !seen.has(record.uuid!); record = this.parentOf(record)) {
      seen.add(record.uuid!);
      chain.push(record);
    }
    return chain.reverse();
  }

  /**
   * Port of Claude Code's sibling recovery: each kept API response gets back its records beside the chain and the
   * results answering its tool calls, preferring results recorded under the response, placed after its last record on
   * the chain. A tool call id two responses share matches neither.
   */
  recoverResponses(chain: SDKNativeMessage[]): SDKNativeMessage[] {
    const chainAssistants = chain.filter(record => record.type === 'assistant');
    if (chainAssistants.length === 0) return chain;
    const kept = new Set(chain.map(record => record.uuid!));
    const parentUuid = (record: SDKNativeMessage) => this.parents.get(record.uuid!);

    const lastOnChain = new Map<string, SDKNativeMessage>();
    for (const assistant of chainAssistants) {
      const id = responseIdOf(assistant);
      if (id) lastOnChain.set(id, assistant);
    }
    const responseRecords = new Map<string, SDKNativeMessage[]>();
    const callOwner = new Map<string, SDKNativeMessage | null>();
    const results: SDKNativeMessage[] = [];
    for (const record of this.records.values()) {
      const id = responseIdOf(record);
      if (id) {
        responseRecords.set(id, [...responseRecords.get(id) ?? [], record]);
        for (const call of blockIds(record, 'tool_use')) {
          const owner = callOwner.get(call);
          callOwner.set(call, owner === undefined || (owner !== null && responseIdOf(owner) === id) ? record : null);
        }
      } else if (isToolResultRecord(record, parentUuid(record))) {
        results.push(record);
      }
    }

    const resultsOf = new Map<string, SDKNativeMessage[]>();
    const linked = new Set<string>();
    const link = (key: string, result: SDKNativeMessage) => {
      if (linked.has(`${key}\n${result.uuid}`)) return;
      linked.add(`${key}\n${result.uuid}`);
      resultsOf.set(key, [...resultsOf.get(key) ?? [], result]);
    };
    const sameThread = (a: SDKNativeMessage, b: SDKNativeMessage) =>
      (a.isSidechain ?? false) === (b.isSidechain ?? false) && a.agentId === b.agentId;
    for (const result of results) {
      link(parentUuid(result)!, result);
      const source = typeof result.sourceToolAssistantUUID === 'string' && result.sourceToolAssistantUUID !== parentUuid(result)
        ? this.records.get(result.sourceToolAssistantUUID)
        : undefined;
      if (source && sameThread(result, source)) link(source.uuid!, result);
      for (const call of blockIds(result, 'tool_result')) {
        const owner = callOwner.get(call);
        if (owner && sameThread(result, owner)) link(owner.uuid!, result);
      }
    }

    const answered = new Set(chain.flatMap(record => blockIds(record, 'tool_result')));
    const byTime = (a: SDKNativeMessage, b: SDKNativeMessage) => (a.timestamp ?? '').localeCompare(b.timestamp ?? '');
    const placed = new Map<string, SDKNativeMessage[]>();
    for (const [id, last] of lastOnChain) {
      const group = responseRecords.get(id) ?? [last];
      const groupUuids = new Set(group.map(record => record.uuid));
      const siblings = group.filter(record => !kept.has(record.uuid!));
      const direct: SDKNativeMessage[] = [];
      const indirect: SDKNativeMessage[] = [];
      const considered = new Set<string>();
      for (const member of group) {
        for (const result of resultsOf.get(member.uuid!) ?? []) {
          if (kept.has(result.uuid!) || considered.has(result.uuid!)) continue;
          considered.add(result.uuid!);
          (groupUuids.has(parentUuid(result) ?? undefined) ? direct : indirect).push(result);
        }
      }
      if (indirect.length > 0) {
        const covered = new Set(answered);
        for (const result of direct) for (const call of blockIds(result, 'tool_result')) covered.add(call);
        indirect.sort((a, b) => this.order.get(a.uuid!)! - this.order.get(b.uuid!)!);
        for (const result of indirect) {
          const calls = blockIds(result, 'tool_result');
          if (!calls.some(call => !covered.has(call) && groupUuids.has(callOwner.get(call)?.uuid))) continue;
          for (const call of calls) covered.add(call);
          direct.push(result);
        }
      }
      if (siblings.length === 0 && direct.length === 0) continue;
      const recovered = [...siblings.sort(byTime), ...direct.sort(byTime)];
      for (const record of recovered) kept.add(record.uuid!);
      placed.set(last.uuid!, recovered);
    }
    return placed.size === 0 ? chain : chain.flatMap(record => [record, ...placed.get(record.uuid!) ?? []]);
  }

  /**
   * Port of the queued prompts Claude Code lists after the latest reply: `queued_command` records hanging off it
   * through other non-message records, unless they lead to a message off the conversation.
   */
  queuedAfter(leaf: SDKNativeMessage, conversation: SDKNativeMessage[]): SDKNativeMessage[] {
    const childrenOf = new Map<string, SDKNativeMessage[]>();
    for (const record of this.records.values()) {
      if (record.parentUuid && !isMessage(record)) childrenOf.set(record.parentUuid, [...childrenOf.get(record.parentUuid) ?? [], record]);
    }
    const seen = new Set(conversation.map(record => record.uuid!));
    const leadsOff = new Set<string>();
    for (const record of this.records.values()) {
      if (!isMessage(record) || record.isSidechain || record.teamName || seen.has(record.uuid!)) continue;
      let parent = record.parentUuid ? this.records.get(record.parentUuid) : undefined;
      while (parent && !seen.has(parent.uuid!) && !leadsOff.has(parent.uuid!)) {
        leadsOff.add(parent.uuid!);
        parent = parent.parentUuid ? this.records.get(parent.parentUuid) : undefined;
      }
    }
    const byTime = (a: SDKNativeMessage, b: SDKNativeMessage) => (a.timestamp ?? '').localeCompare(b.timestamp ?? '');
    const queued: SDKNativeMessage[] = [];
    const pending = [leaf];
    while (pending.length > 0) {
      const record = pending.pop()!;
      if (record !== leaf) {
        if (seen.has(record.uuid!)) continue;
        seen.add(record.uuid!);
        if (record.type === 'attachment' && record.attachment?.type === 'queued_command' && !leadsOff.has(record.uuid!)) queued.push(record);
      }
      const children = [...childrenOf.get(record.uuid!) ?? []].sort(byTime);
      for (let i = children.length - 1; i >= 0; i--) if (!seen.has(children[i].uuid!)) pending.push(children[i]);
    }
    return queued;
  }
}

/**
 * Claude Code's relinking at compaction boundaries: preserved records follow the summary, and the summary's other
 * children follow them. A boundary that links back to earlier history keeps its records where they were written.
 */
function relinkCompactions(records: Map<string, SDKNativeMessage>): Map<string, string | null | undefined> {
  const parents = new Map<string, string | null | undefined>();
  let previous: string | undefined;
  for (const [uuid, record] of records) {
    const parent = record.parentUuid ? records.get(record.parentUuid) : undefined;
    const follows = record.type !== 'progress' && (parent?.type === 'progress' || (!('parentUuid' in record) && CONVERSATION_TYPES.has(record.type)));
    parents.set(uuid, follows ? previous : record.parentUuid);
    if (record.type !== 'progress') previous = uuid;
  }
  for (const record of records.values()) {
    if (!isCompactBoundary(record) || record.logicalParentUuid) continue;
    const messages = record.compactMetadata?.preservedMessages;
    const segment = record.compactMetadata?.preservedSegment;
    if (messages) {
      if (messages.uuids.length === 0 || messages.uuids.some(uuid => !records.has(uuid))) continue;
      let parent = messages.anchorUuid;
      for (const uuid of messages.uuids) {
        parents.set(uuid, parent);
        parent = uuid;
      }
      for (const [uuid, current] of parents) {
        if (current === messages.anchorUuid && uuid !== messages.uuids[0]) parents.set(uuid, parent);
      }
    } else if (segment) {
      if (records.has(segment.headUuid)) parents.set(segment.headUuid, segment.anchorUuid);
      for (const [uuid, current] of parents) {
        if (current === segment.anchorUuid && uuid !== segment.headUuid) parents.set(uuid, segment.tailUuid);
      }
    }
  }
  return parents;
}

/** Keeps each record without an id beside the shown records written around it (see `filterActiveBranch`). */
function withRecordsWithoutIds(entries: SDKNativeMessage[], conversation: SDKNativeMessage[]): SDKNativeMessage[] {
  const shown = new Set(conversation);
  const before: SDKNativeMessage[] = [];
  const after = new Map<SDKNativeMessage, SDKNativeMessage[]>();
  let previous: SDKNativeMessage | undefined;
  let pending: SDKNativeMessage[] = [];
  for (const entry of entries) {
    if (!entry.uuid) {
      pending.push(entry);
      continue;
    }
    if (shown.has(entry) && (!previous || shown.has(previous))) {
      if (previous) after.set(previous, [...after.get(previous) ?? [], ...pending]);
      else before.push(...pending);
    }
    pending = [];
    previous = entry;
  }
  if (previous && shown.has(previous)) after.set(previous, [...after.get(previous) ?? [], ...pending]);
  return [...before, ...conversation.flatMap(record => [record, ...after.get(record) ?? []])];
}

const CONVERSATION_TYPES = new Set<SDKNativeMessage['type']>(['user', 'assistant', 'system', 'attachment']);

function isMessage(record: SDKNativeMessage): boolean {
  return record.type === 'user' || record.type === 'assistant';
}

function isCompactBoundary(record: SDKNativeMessage): boolean {
  return record.type === 'system' && record.subtype === 'compact_boundary';
}

/** Ids named by a record's content blocks of one type, skipping malformed blocks as Claude Code does. */
function blockIds(record: SDKNativeMessage, type: 'tool_use' | 'tool_result'): string[] {
  const content = record.message?.content;
  if (!Array.isArray(content)) return [];
  const key = type === 'tool_use' ? 'id' : 'tool_use_id';
  const ids: string[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== 'object' || block === null) continue;
    const fields = block as Record<string, unknown>;
    if (fields.type === type && typeof fields[key] === 'string') ids.push(fields[key]);
  }
  return ids;
}

function responseIdOf(record: SDKNativeMessage): string | undefined {
  return record.type === 'assistant' && typeof record.message?.id === 'string' ? record.message.id : undefined;
}

function isToolResultRecord(record: SDKNativeMessage, parentUuid: string | null | undefined): boolean {
  const content = record.message?.content;
  return record.type === 'user' && !!parentUuid && Array.isArray(content)
    && (content as unknown[]).some(block => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result');
}
