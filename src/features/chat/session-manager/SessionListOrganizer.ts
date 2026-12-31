import type {
  ConversationMeta,
  ProjectReader,
  ProjectRecord,
  SessionManagerOrganization,
  SessionManagerSort,
} from '@/core/types';
import { orderProjects } from '@/features/chat/projects/projectOrder';
import { isProvisionalNotePath } from '@/features/chat/session-manager/ProvisionalNoteNames';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';

export type SessionListSectionKind = 'list' | 'recency' | 'content' | 'ungrouped' | 'missing' | 'task' | 'project';

export interface SessionListSection {
  key: string;
  kind: SessionListSectionKind;
  label?: string;
  contentPath?: string;
  taskFolderPath?: string;
  /** The live project the section's chats belong to. */
  projectId?: string;
  conversations: ConversationMeta[];
  /** A recency group's: when its first member ages into an older group, so a list built before then is stale. */
  regroupsAt?: number;
}

/** A live project with its listed members. */
export interface ProjectListSection extends SessionListSection {
  kind: 'project';
  project: ProjectRecord;
  groups?: SessionListSection[];
}

/** Live project records; a conversation's `projectId` counts only when `get` resolves it. */
export type SessionListProjects = Pick<ProjectReader, 'list' | 'get'>;

interface OrganizeSessionListOptions {
  organization: SessionManagerOrganization;
  groupTasks?: boolean;
  sort: SessionManagerSort;
  language: string;
  includeContentPaths?: readonly string[];
  contentExists?: (contentPath: string) => boolean;
  contentIsNote?: (contentPath: string) => boolean;
  /** Splits the flat list into recency groups relative to `now`. */
  groupByRecency?: { now: number };
  /** The project that separates tasks sharing a folder, listed in this scope or not. */
  liveProjectIdOf?: (conversation: ConversationMeta) => string | undefined;
  /** The activity that places a session when sorting by last update; a fold's parent takes its newest member's. */
  activityOf?: (conversation: ConversationMeta) => number;
}

const DAY_MS = 86_400_000;
const RECENCY_GROUPS: ReadonlyArray<{ key: string; label: TranslationKey; maxAgeDays: number }> = [
  { key: 'recency:7d', label: 'chat.sessions.recency.week', maxAgeDays: 7 },
  { key: 'recency:14d', label: 'chat.sessions.recency.twoWeeks', maxAgeDays: 14 },
  { key: 'recency:30d', label: 'chat.sessions.recency.month', maxAgeDays: 30 },
  { key: 'recency:older', label: 'chat.sessions.recency.older', maxAgeDays: Infinity },
];

export function isLegacyProvisionalLinkedContent(
  contentPath: string,
  options: Pick<OrganizeSessionListOptions, 'contentExists' | 'contentIsNote' | 'language'>,
): boolean {
  if (!isProvisionalNotePath(contentPath, options.language)) return false;
  if (options.contentExists?.(contentPath) === false) return false;
  return options.contentIsNote?.(contentPath) !== false;
}

type SortTimestamp = (conversation: ConversationMeta) => number;

function sortTimestampOf(
  sort: SessionManagerSort,
  activityOf: SortTimestamp = conversation => conversation.lastActivityAt,
): SortTimestamp {
  return sort === 'created' ? conversation => conversation.createdAt : activityOf;
}

function groupByRecency(
  sortedConversations: readonly ConversationMeta[],
  timestampOf: SortTimestamp,
  now: number,
): SessionListSection[] {
  const sections = RECENCY_GROUPS.map(({ key, label }): SessionListSection => ({
    key,
    kind: 'recency',
    label: t(label),
    conversations: [],
  }));
  for (const conversation of sortedConversations) {
    const timestamp = timestampOf(conversation);
    const index = RECENCY_GROUPS.findIndex(({ maxAgeDays }) => (now - timestamp) / DAY_MS < maxAgeDays);
    const section = sections[index];
    section.conversations.push(conversation);
    const regroupsAt = timestamp + RECENCY_GROUPS[index].maxAgeDays * DAY_MS;
    if (Number.isFinite(regroupsAt)) section.regroupsAt = Math.min(section.regroupsAt ?? Infinity, regroupsAt);
  }
  return sections.filter(section => section.conversations.length > 0);
}

/** Shared by every sort: constructing a collator per comparison dominates large lists. */
const labelCollator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const idCollator = new Intl.Collator();

function compareConversations(
  left: ConversationMeta,
  right: ConversationMeta,
  timestampOf: SortTimestamp,
): number {
  return timestampOf(right) - timestampOf(left)
    || labelCollator.compare(left.title, right.title)
    || idCollator.compare(left.id, right.id);
}

const PROJECT_SECTION_KEY_PREFIX = 'project:';

export function projectSectionKey(projectId: string): string {
  return `${PROJECT_SECTION_KEY_PREFIX}${projectId}`;
}

export function isProjectSectionKey(key: string): boolean {
  return key.startsWith(PROJECT_SECTION_KEY_PREFIX);
}

/** Collapse key of a whole session-manager section; kept with the group keys so search expands it too. */
export function sessionManagerSectionKey(section: 'projects' | 'sessions' | 'archived'): string {
  return `section:${section}`;
}

/** Pinned projects first, each group in the user's project order. */
function sortProjects(records: readonly ProjectRecord[], projectOrder: readonly string[]): ProjectRecord[] {
  return orderProjects(records, projectOrder)
    .sort((left, right) => Number(right.isPinned) - Number(left.isPinned));
}

export function getLinkedContentTitle(contentPath: string): string {
  const filename = contentPath.replace(/\\/g, '/').split('/').pop() ?? contentPath;
  return filename.replace(/\.md$/i, '');
}

/** Keys keep the same file or folder independent across projects. */
function groupKey(kind: SessionListSectionKind, path: string, projectId?: string): string {
  return projectId ? `member:${JSON.stringify([projectId, kind, path])}` : `${kind}:${path}`;
}

type GroupingOptions = Pick<
  OrganizeSessionListOptions, 'groupTasks' | 'liveProjectIdOf' | 'contentExists' | 'contentIsNote' | 'language'
>;

function contentSection(
  contentPath: string,
  options: Pick<OrganizeSessionListOptions, 'contentExists'>,
  projectId?: string,
): SessionListSection {
  const kind = options.contentExists?.(contentPath) === false ? 'missing' : 'content';
  return {
    key: groupKey(kind, contentPath, projectId), kind, projectId,
    label: getLinkedContentTitle(contentPath), contentPath, conversations: [],
  };
}

function taskSection(taskFolderPath: string, projectId?: string): SessionListSection {
  return {
    key: groupKey('task', taskFolderPath, projectId), kind: 'task', projectId,
    label: taskFolderPath.split('/').pop(), taskFolderPath, conversations: [],
  };
}

/** The empty task or linked note section a chat belongs to; null for a loose chat. */
function sectionFor(
  chat: ConversationMeta,
  options: GroupingOptions,
  projectId?: string,
): SessionListSection | null {
  const folder = options.groupTasks ? chat.chatMembership?.taskFolderPath : undefined;
  if (folder) return taskSection(folder, options.liveProjectIdOf?.(chat));
  const note = chat.chatMembership ? undefined : chat.linkedContentPath;
  return note && !isLegacyProvisionalLinkedContent(note, options) ? contentSection(note, options, projectId) : null;
}

/**
 * Groups take the order of their first (most recent) chat; requested content without chats comes last. Chats without a
 * task or note share the Unlinked group, or stand alone in a project.
 */
function organizeGroups(
  sorted: readonly ConversationMeta[],
  options: GroupingOptions & Pick<OrganizeSessionListOptions, 'includeContentPaths'>,
  projectId?: string,
): SessionListSection[] {
  const sections: SessionListSection[] = [];
  const groups = new Map<string, SessionListSection>();
  const groupFor = (section: SessionListSection): SessionListSection => {
    const existing = groups.get(section.key);
    if (existing) return existing;
    groups.set(section.key, section);
    sections.push(section);
    return section;
  };
  for (const chat of sorted) {
    const section = sectionFor(chat, options, projectId);
    if (section) {
      groupFor(section).conversations.push(chat);
    } else if (projectId) {
      sections.push({ kind: 'list', key: chat.id, conversations: [chat] });
    } else {
      groupFor({ key: 'ungrouped', kind: 'ungrouped', label: t('chat.sessions.unlinked'), conversations: [] })
        .conversations.push(chat);
    }
  }
  const requested = (options.includeContentPaths ?? []).map(path => contentSection(path, options));
  for (const section of requested.sort((left, right) => labelCollator.compare(left.label!, right.label!))) groupFor(section);
  return sections;
}

export function organizeSessionList(
  conversations: readonly ConversationMeta[],
  options: OrganizeSessionListOptions,
): SessionListSection[] {
  const timestampOf = sortTimestampOf(options.sort, options.activityOf);
  const sortedConversations = [...conversations].sort((left, right) => (
    compareConversations(left, right, timestampOf)
  ));
  if (options.organization === 'list') {
    if (options.groupByRecency) {
      return groupByRecency(sortedConversations, timestampOf, options.groupByRecency.now);
    }
    return [{
      key: 'list',
      kind: 'list',
      conversations: sortedConversations,
    }];
  }

  return organizeGroups(sortedConversations, options);
}

export interface SessionListModelOptions {
  organization: SessionManagerOrganization;
  groupTasks?: boolean;
  sort: SessionManagerSort;
  language: string;
  scope?: 'active' | 'archived';
  searchQuery?: string;
  /** Partitions pinned sessions and pinned Linked content into their own section, outside the archive. */
  showPinnedSection?: boolean;
  pinnedLinkedContentPaths?: ReadonlySet<string>;
  /**
   * Live project records for a projects section: unarchived projects outside the archive; in it, archived projects and
   * any with archived members.
   * Members of a listed project are listed only there, unless pinned with a Pinned section; without it, every
   * session stays in the session list.
   */
  projects?: SessionListProjects;
  /** The saved project order (`savedProjectOrder`). */
  projectOrder?: readonly string[];
  isGroupCollapsed?: (groupKey: string) => boolean;
  contentExists?: (contentPath: string) => boolean;
  contentIsNote?: (contentPath: string) => boolean;
  /** Divides an unpinned flat list into recency groups relative to `now`. */
  groupByRecency?: { now: number };
  /** Group delegates under the original chat except while searching. */
  foldLineage?: boolean;
}

/** The projects listed in a scope. The archive also lists an active project, for its archived members. */
function projectsInScope(
  projects: SessionListProjects | undefined,
  scope: SessionListModelOptions['scope'],
  scopedConversations: readonly ConversationMeta[],
): SessionListProjects | undefined {
  if (!projects) return undefined;
  const memberProjectIds = new Set(scopedConversations.map(({ projectId }) => projectId));
  const isListed = (project: ProjectRecord): boolean => (
    scope === 'archived' ? project.isArchived || memberProjectIds.has(project.id) : !project.isArchived
  );
  return {
    list: () => projects.list().filter(isListed),
    get: (id) => {
      const project = projects.get(id);
      return project && isListed(project) ? project : null;
    },
  };
}

/** What a session list shows, derived from the conversation list without any DOM. */
export interface SessionListModel {
  readonly hasSearchTerms: boolean;
  /** No session or pinned Linked content group matches the scope and search; projects do not count. */
  readonly isEmpty: boolean;
  /**
   * Every listed project matching the search, pinned first, with its matching members (pinned members are listed
   * under Pinned instead); null without the section. With a Pinned section, pinned projects move there.
   */
  readonly projectSections: readonly ProjectListSection[] | null;
  /** Pinned projects listed under Pinned with all their matching members, pinned or not. */
  readonly pinnedProjectSections: readonly ProjectListSection[];
  readonly pinnedContentSections: readonly SessionListSection[];
  /** Pinned sessions outside pinned Linked content groups, in list order. */
  readonly pinnedConversations: readonly ConversationMeta[];
  readonly sections: readonly SessionListSection[];
  /** Group keys in display order for Linked content organization; null for flat lists. */
  readonly groupKeys: readonly string[] | null;
  /** Every in-scope session per task or Linked content group key, ignoring search and pinning, for group actions. */
  readonly conversationsByGroup: ReadonlyMap<string, readonly ConversationMeta[]>;
  /** Every in-scope session per listed project, ignoring search and pinning, for project actions. */
  readonly conversationsByProject: ReadonlyMap<string, readonly ConversationMeta[]>;
  /** Session list rows shown when every expanded group is fully paged in. */
  readonly visibleConversationTotal: number;
  /**
   * All delegates by original chat, including non-matches during search for Archive and Restore.
   * A fold stays within one top-level section (Pinned, projects, sessions).
   */
  readonly delegatesByRoot: ReadonlyMap<string, readonly ConversationMeta[]>;
}

function delegationParent(
  session: ConversationMeta,
  byId: ReadonlyMap<string, ConversationMeta>,
): ConversationMeta | undefined {
  const { origin, chatMembership } = session;
  // Older forks can still carry worker membership. They have their own row like any other fork.
  if (session.isPinned || origin?.kind === 'fork') return undefined;
  // Delegates stay under the task even when their immediate parent is gone.
  if (chatMembership) {
    if (chatMembership.role !== 'worker' || chatMembership.phase !== 'ready') return undefined;
    const owner = byId.get(chatMembership.orchestratorId);
    return owner?.chatMembership?.role === 'orchestrator' ? owner : undefined;
  }
  if (origin?.kind !== 'session-tool') return undefined;
  const caller = byId.get(origin.conversationId);
  if (caller?.chatMembership || (session.linkedContentPath && session.linkedContentPath !== caller?.linkedContentPath)) {
    return undefined;
  }
  return caller;
}

function groupDelegates(
  conversations: readonly ConversationMeta[],
  listed: readonly ConversationMeta[],
  sameSection: (session: ConversationMeta, parent: ConversationMeta) => boolean,
): Map<string, ConversationMeta[]> {
  const byId = new Map(conversations.map(session => [session.id, session]));
  const inScope = new Set(listed);
  const nested = new Set<string>();
  const byParent = groupBy(conversations, session => {
    const parent = delegationParent(session, byId);
    if (!parent || !sameSection(session, parent)) return undefined;
    nested.add(session.id);
    return parent.id;
  });

  // Follow the entire chain across archive boundaries. The first in-scope chat on each
  // branch owns its visible descendants. Cycles have no root and stay unfolded.
  const groups = new Map<string, ConversationMeta[]>();
  const queue: { session: ConversationMeta; root?: string }[] = [];
  for (const id of byParent.keys()) {
    if (!nested.has(id)) queue.push({ session: byId.get(id)! });
  }
  for (const { session, root } of queue) {
    const visible = inScope.has(session);
    if (visible && root) {
      const delegates = groups.get(root) ?? [];
      delegates.push(session);
      groups.set(root, delegates);
    }
    const nextRoot = root ?? (visible ? session.id : undefined);
    for (const child of byParent.get(session.id) ?? []) queue.push({ session: child, root: nextRoot });
  }
  return groups;
}

function getSearchTerms(searchQuery: string | undefined): string[] {
  return (searchQuery ?? '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

function groupBy(
  conversations: readonly ConversationMeta[],
  keyOf: (conversation: ConversationMeta) => string | undefined,
): Map<string, ConversationMeta[]> {
  const groups = new Map<string, ConversationMeta[]>();
  for (const conversation of conversations) {
    const key = keyOf(conversation);
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(conversation);
    groups.set(key, group);
  }
  return groups;
}

/**
 * Scopes, searches, partitions, and organizes sessions for one list render.
 *
 * Sessions group by live project (its own section) or, with Linked content organization, by
 * Linked content; project membership wins. Pinning only moves a session, project, or Linked content group to
 * Pinned, where a pinned group keeps all its members. The archive groups the same way: it lists archived projects, and
 * active ones for their archived members.
 */
export function deriveSessionListModel(
  conversations: readonly ConversationMeta[],
  options: SessionListModelOptions,
): SessionListModel {
  const { organization, sort, language } = options;
  const isGrouped = organization === 'linked-content';
  const showPinnedSection = !!options.showPinnedSection && options.scope !== 'archived';
  const scopedConversations = options.scope === 'archived'
    ? conversations.filter(conversation => conversation.isArchived)
    : options.scope === 'active'
      ? conversations.filter(conversation => !conversation.isArchived)
      : conversations;
  const searchTerms = getSearchTerms(options.searchQuery);
  const matchesSearch = (text: string): boolean => {
    const searchableText = text.toLocaleLowerCase();
    return searchTerms.every(term => searchableText.includes(term));
  };
  const projects = projectsInScope(options.projects, options.scope, scopedConversations);
  const conversationsByProject = groupBy(scopedConversations, conversation => (
    projects?.get(conversation.projectId)?.id
  ));
  const liveProjectIdOf = ({ projectId }: ConversationMeta): string | undefined => options.projects?.get(projectId)?.id;
  const grouping: GroupingOptions = { ...options, liveProjectIdOf };
  const conversationsByGroup = groupBy(isGrouped ? scopedConversations : [], conversation => (
    sectionFor(conversation, grouping, projects?.get(conversation.projectId)?.id)?.key
  ));
  // A pinned project moves to Pinned whole. Otherwise pinning keeps the membership, but a pinned member is
  // listed under Pinned instead of its project.
  const isPinnedProject = (project: ProjectRecord): boolean => showPinnedSection && project.isPinned;
  const isListedAsPinned = (conversation: ConversationMeta, project: ProjectRecord): boolean => (
    showPinnedSection && conversation.isPinned === true && !isPinnedProject(project)
  );
  const listedConversations = projects
    ? scopedConversations.filter((conversation) => {
        const project = projects.get(conversation.projectId);
        return !project || isListedAsPinned(conversation, project);
      })
    : scopedConversations;
  // A member also matches by its live project's name, so one listed under Pinned is found like its project.
  const matchesConversation = (conversation: ConversationMeta): boolean => matchesSearch([
    conversation.title,
    conversation.chatMembership?.taskFolderPath ?? conversation.linkedContentPath ?? '',
    projects?.get(conversation.projectId)?.name ?? '',
  ].join('\n'));
  const filteredConversations = searchTerms.length === 0
    ? listedConversations
    : listedConversations.filter(matchesConversation);
  // A project matching the search lists all its members; otherwise it lists only matching members, if any.
  const projectSections = projects
    ? sortProjects(projects.list(), options.projectOrder ?? []).flatMap((project) => {
        const nameMatches = matchesSearch(project.name);
        const members = (conversationsByProject.get(project.id) ?? []).filter(conversation => (
          !isListedAsPinned(conversation, project) && (nameMatches || matchesConversation(conversation))
        ));
        if (!nameMatches && members.length === 0) return [];
        const section: ProjectListSection = {
          key: projectSectionKey(project.id),
          kind: 'project',
          project,
          projectId: project.id,
          conversations: members,
        };
        return [section];
      })
    : null;
  const pinnedProjectSections = projectSections?.filter(section => isPinnedProject(section.project)) ?? [];
  const unpinnedProjectSections = projectSections?.filter(section => !isPinnedProject(section.project)) ?? null;
  // Project membership wins over Linked content, so a pinned member listed under Pinned joins no Linked content group.
  const linkedContentPathOf = (conversation: ConversationMeta): string | undefined => (
    projects?.get(conversation.projectId) || conversation.chatMembership ? undefined : conversation.linkedContentPath
  );
  const pinnedLinkedContentPaths = isGrouped
    && showPinnedSection
    ? options.pinnedLinkedContentPaths ?? new Set<string>()
    : new Set<string>();
  const isInPinnedContentGroup = (conversation: ConversationMeta): boolean => {
    const contentPath = linkedContentPathOf(conversation);
    return !!contentPath && pinnedLinkedContentPaths.has(contentPath);
  };
  const inPinned = (session: ConversationMeta): boolean => showPinnedSection && (
    !!session.isPinned || isInPinnedContentGroup(session) || !!projects?.get(session.projectId)?.isPinned
  );
  const pinnedContentRows = filteredConversations.filter(isInPinnedContentGroup);
  const pinnedRows = showPinnedSection
    ? filteredConversations.filter(conversation => conversation.isPinned && !isInPinnedContentGroup(conversation))
    : [];
  const sessionRows = showPinnedSection
    ? filteredConversations.filter(conversation => !inPinned(conversation))
    : filteredConversations;

  // Search changes the visible rows, never which sessions Archive and Restore act on.
  const delegatesByRoot = options.foldLineage
    ? groupDelegates(conversations, scopedConversations, (session, parent) => (
        // A chain can pass through chats, and so projects, that this scope does not list.
        liveProjectIdOf(session) === liveProjectIdOf(parent)
        && inPinned(session) === inPinned(parent)
      ))
    : new Map<string, ConversationMeta[]>();
  const foldedIds = new Set<string>();
  const activity = new Map<string, number>();
  const activityOf = (session: ConversationMeta) => Math.max(session.lastActivityAt, activity.get(session.id) ?? 0);
  const timestampOf = sortTimestampOf(sort, activityOf);
  if (searchTerms.length === 0) {
    for (const [rootId, delegates] of delegatesByRoot) {
      for (const delegate of delegates) {
        foldedIds.add(delegate.id);
        activity.set(rootId, Math.max(activity.get(rootId) ?? 0, delegate.lastActivityAt));
      }
      delegates.sort((left, right) => compareConversations(left, right, timestampOf));
    }
  }
  const isListed = (conversation: ConversationMeta): boolean => !foldedIds.has(conversation.id);
  const listedProjectSection = (section: ProjectListSection): ProjectListSection => {
    const members = section.conversations.filter(isListed)
      .sort((left, right) => compareConversations(left, right, timestampOf));
    return {
      ...section, conversations: members,
      ...(options.groupTasks && isGrouped && {
        groups: organizeGroups(members, grouping, section.project.id),
      }),
    };
  };
  const listedPinnedProjectSections = pinnedProjectSections.map(listedProjectSection);
  const listedProjectSections = unpinnedProjectSections?.map(listedProjectSection) ?? null;
  const pinnedContentConversations = pinnedContentRows.filter(isListed);
  const sessionConversations = sessionRows.filter(isListed);

  const pinnedPathsWithMatchingSessions = new Set(
    pinnedContentRows.flatMap(conversation => (
      conversation.linkedContentPath ? [conversation.linkedContentPath] : []
    )),
  );
  const visiblePinnedContentPaths = [...pinnedLinkedContentPaths].filter(contentPath => (
    searchTerms.length === 0
    || pinnedPathsWithMatchingSessions.has(contentPath)
    || matchesSearch(contentPath)
  ));
  const pinnedContentSections = organizeSessionList(pinnedContentConversations, {
    organization: 'linked-content',
    sort,
    language,
    includeContentPaths: visiblePinnedContentPaths,
    contentExists: options.contentExists,
    contentIsNote: options.contentIsNote,
    activityOf,
  }).filter(section => section.contentPath !== undefined);
  const isEmpty = filteredConversations.length === 0 && pinnedContentSections.length === 0;
  if (isEmpty) {
    return {
      hasSearchTerms: searchTerms.length > 0,
      isEmpty,
      projectSections: listedProjectSections,
      pinnedProjectSections: listedPinnedProjectSections,
      pinnedContentSections,
      pinnedConversations: [],
      sections: [],
      groupKeys: isGrouped ? [] : null,
      conversationsByGroup,
      conversationsByProject,
      visibleConversationTotal: 0,
      delegatesByRoot,
    };
  }

  const sortedPinnedConversations = pinnedRows.filter(isListed)
    .sort((left, right) => compareConversations(left, right, timestampOf));
  const sections = organizeSessionList(sessionConversations, {
    organization,
    groupTasks: options.groupTasks,
    liveProjectIdOf,
    sort,
    language,
    contentExists: options.contentExists,
    contentIsNote: options.contentIsNote,
    groupByRecency: options.groupByRecency,
    activityOf,
  });
  const countExpanded = (groupSections: readonly SessionListSection[]): number => (
    groupSections.reduce((total, section) => (
      options.isGroupCollapsed?.(section.key) ? total : total + section.conversations.length
    ), 0)
  );
  const visibleSessionConversationTotal = isGrouped
    ? countExpanded(sections)
    : sessionConversations.length;
  return {
    hasSearchTerms: searchTerms.length > 0,
    isEmpty,
    projectSections: listedProjectSections,
    pinnedProjectSections: listedPinnedProjectSections,
    pinnedContentSections,
    pinnedConversations: sortedPinnedConversations,
    sections,
    groupKeys: isGrouped
      ? [...pinnedContentSections.map(({ key }) => key), ...sections.map(({ key }) => key)]
      : null,
    conversationsByGroup,
    conversationsByProject,
    delegatesByRoot,
    visibleConversationTotal: countExpanded(pinnedContentSections)
      + sortedPinnedConversations.length
      + visibleSessionConversationTotal,
  };
}
