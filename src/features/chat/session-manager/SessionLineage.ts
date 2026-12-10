import type { ConversationMeta, ConversationOriginKind } from '@/core/types';

const LINEAGE_FOLD_KEY_PREFIX = 'lineage:';

/** Collapse key of the sessions folded under `parentId`; folds start collapsed. */
export function lineageFoldKey(parentId: string): string {
  return `${LINEAGE_FOLD_KEY_PREFIX}${parentId}`;
}

export function isLineageFoldKey(key: string): boolean {
  return key.startsWith(LINEAGE_FOLD_KEY_PREFIX);
}

const LINEAGE_ICONS: Readonly<Record<ConversationOriginKind, string>> = {
  'session-tool': 'bot',
  fork: 'git-branch',
  handoff: 'arrow-right-left',
};

export function lineageIcon(kind: ConversationOriginKind): string {
  return LINEAGE_ICONS[kind];
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Counts sessions by how they were started, such as "2 Agent Sessions · 1 Fork". */
export function lineageChildrenLabel(children: readonly ConversationMeta[]): string {
  const started = children.filter(child => child.origin?.kind === 'session-tool').length;
  const forked = children.filter(child => child.origin?.kind === 'fork').length;
  const handedOff = children.filter(child => child.origin?.kind === 'handoff').length;
  return [
    started > 0 ? plural(started, 'Agent Session', 'Agent Sessions') : '',
    forked > 0 ? plural(forked, 'Fork', 'Forks') : '',
    handedOff > 0 ? plural(handedOff, 'Handoff', 'Handoffs') : '',
  ].filter(Boolean).join(' · ');
}

export interface SessionLineage {
  /** The session that started this one, while it still exists. */
  readonly parent: { readonly kind: ConversationOriginKind; readonly title: string } | null;
  /** Sessions this one started or that were forked from it, in any scope. */
  readonly children: readonly ConversationMeta[];
}

/** Describes each session's lineage within `conversations`, indexed once so describing a row costs no list scan. */
export function indexLineage(
  conversations: readonly ConversationMeta[],
): (conversation: ConversationMeta) => SessionLineage {
  const byId = new Map<string, ConversationMeta>();
  const childrenById = new Map<string, ConversationMeta[]>();
  for (const candidate of conversations) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
    const parentId = candidate.origin?.conversationId;
    if (parentId === undefined || parentId === candidate.id) continue;
    const children = childrenById.get(parentId);
    if (children) children.push(candidate);
    else childrenById.set(parentId, [candidate]);
  }
  return (conversation) => {
    const { origin } = conversation;
    const parent = origin && origin.conversationId !== conversation.id ? byId.get(origin.conversationId) : undefined;
    return {
      parent: origin && parent ? { kind: origin.kind, title: parent.title } : null,
      children: childrenById.get(conversation.id) ?? [],
    };
  };
}
