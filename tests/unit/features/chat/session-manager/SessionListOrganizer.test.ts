import { testClock } from '@test/helpers/testClock';

import type { ConversationMeta, ProjectReader, ProjectRecord } from '@/core/types';
import {
  deriveSessionListModel,
  organizeSessionList,
} from '@/features/chat/session-manager/SessionListOrganizer';

function createConversation(
  id: string,
  overrides: Partial<ConversationMeta> = {},
): ConversationMeta {
  return {
    id,
    providerId: 'claude',
    title: id,
    createdAt: 1,
    lastActivityAt: 1,
    ...overrides,
  };
}

describe('SessionListOrganizer', () => {
  it('groups by full note path and keeps same-name notes in separate groups', () => {
    const sections = organizeSessionList([
      createConversation('a', { linkedContentPath: 'Projects/A/Plan.md', lastActivityAt: 10 }),
      createConversation('b', { linkedContentPath: 'Projects/B/Plan.md', lastActivityAt: 30 }),
      createConversation('c', { linkedContentPath: 'Projects/A/Plan.md', lastActivityAt: 20 }),
    ], {
      organization: 'linked-content',
      sort: 'last-updated',
      language: 'en',
      contentExists: () => true,
    });

    expect(sections.map(section => section.contentPath)).toEqual([
      'Projects/B/Plan.md',
      'Projects/A/Plan.md',
    ]);
    expect(sections.map(section => section.label)).toEqual(['Plan', 'Plan']);
    expect(sections[1].conversations.map(conversation => conversation.id)).toEqual(['c', 'a']);
  });

  it('keeps unlinked and provisional sessions out of content groups', () => {
    const sections = organizeSessionList([
      createConversation('unlinked', { lastActivityAt: 20 }),
      createConversation('provisional', {
        linkedContentPath: 'Inbox/Untitled 2.md',
        lastActivityAt: 30,
      }),
      createConversation('linked', {
        linkedContentPath: 'Notes/Real note.md',
        lastActivityAt: 10,
      }),
    ], {
      organization: 'linked-content',
      sort: 'last-updated',
      language: 'en',
      contentExists: () => true,
    });

    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ kind: 'ungrouped', label: 'Unlinked' });
    expect(sections[0].conversations.map(conversation => conversation.id)).toEqual([
      'provisional',
      'unlinked',
    ]);
    expect(sections[1]).toMatchObject({ kind: 'content', contentPath: 'Notes/Real note.md' });
  });

  it('does not suppress existing folders or non-Note files with provisional names', () => {
    const sections = organizeSessionList([
      createConversation('folder', {
        linkedContentPath: 'Projects/Untitled',
        lastActivityAt: 20,
      }),
      createConversation('file', {
        linkedContentPath: 'Assets/Untitled',
        lastActivityAt: 10,
      }),
    ], {
      organization: 'linked-content',
      sort: 'last-updated',
      language: 'en',
      contentExists: () => true,
      contentIsNote: () => false,
    });

    expect(sections.map(section => section.contentPath)).toEqual([
      'Projects/Untitled',
      'Assets/Untitled',
    ]);
    expect(sections.flatMap(section => section.conversations).map(({ id }) => id))
      .toEqual(['folder', 'file']);
  });

  it('retains missing note paths as distinct missing groups', () => {
    const sections = organizeSessionList([
      createConversation('missing-a', { linkedContentPath: 'Gone/A.md' }),
      createConversation('missing-b', { linkedContentPath: 'Gone/B.md' }),
      createConversation('missing-untitled', { linkedContentPath: 'Gone/Untitled.md' }),
    ], {
      organization: 'linked-content',
      sort: 'created',
      language: 'en',
      contentExists: () => false,
    });

    expect(sections.map(section => ({
      kind: section.kind,
      label: section.label,
      contentPath: section.contentPath,
    }))).toEqual([
      { kind: 'missing', label: 'A', contentPath: 'Gone/A.md' },
      { kind: 'missing', label: 'B', contentPath: 'Gone/B.md' },
      { kind: 'missing', label: 'Untitled', contentPath: 'Gone/Untitled.md' },
    ]);
  });

  it('includes requested linked-content groups even when they have no sessions', () => {
    const sections = organizeSessionList([], {
      organization: 'linked-content',
      sort: 'last-updated',
      language: 'en',
      includeContentPaths: ['Projects/Plan.md'],
      contentExists: () => true,
    });

    expect(sections).toEqual([{
      conversations: [],
      key: 'content:Projects/Plan.md',
      kind: 'content',
      label: 'Plan',
      contentPath: 'Projects/Plan.md',
    }]);
  });

  it('returns one flat section for the chronological organization', () => {
    const sections = organizeSessionList([
      createConversation('older', { title: 'A older', createdAt: 2, lastActivityAt: 10 }),
      createConversation('newer', { title: 'Z newer', createdAt: 1, lastActivityAt: 20 }),
    ], {
      organization: 'list',
      sort: 'last-updated',
      language: 'en',
    });

    expect(sections).toHaveLength(1);
    expect(sections[0].kind).toBe('list');
    expect(sections[0].conversations.map(conversation => conversation.id)).toEqual([
      'newer',
      'older',
    ]);
  });

  it.each(['last-updated', 'created'] as const)(
    'splits the flat list into recency groups by the %s timestamp',
    (sort) => {
      const now = testClock();
      const ago = (days: number): number => now().getTime() - days * 86_400_000;
      const at = (days: number): Partial<ConversationMeta> => (
        sort === 'created'
          ? { createdAt: ago(days), lastActivityAt: ago(0) }
          : { createdAt: ago(100), lastActivityAt: ago(days) }
      );
      const sections = organizeSessionList([
        createConversation('today', at(0)),
        createConversation('six-days', at(6.9)),
        createConversation('seven-days', at(7)),
        createConversation('thirteen-days', at(13.9)),
        createConversation('fourteen-days', at(14)),
        createConversation('twenty-nine-days', at(29.9)),
        createConversation('thirty-days', at(30)),
        createConversation('ancient', at(400)),
      ], {
        organization: 'list',
        sort,
        language: 'en',
        groupByRecency: { now: now().getTime() },
      });

      expect(sections.map(section => [section.label, section.conversations.map(({ id }) => id)])).toEqual([
        ['Past week', ['today', 'six-days']],
        ['Past 2 weeks', ['seven-days', 'thirteen-days']],
        ['Past month', ['fourteen-days', 'twenty-nine-days']],
        ['Older', ['thirty-days', 'ancient']],
      ]);
    },
  );
});

describe('deriveSessionListModel', () => {
  const conversations = [
    createConversation('plan-a', { title: 'Plan draft', linkedContentPath: 'Projects/Plan.md', lastActivityAt: 5 }),
    createConversation('plan-b', { title: 'Plan review', linkedContentPath: 'Projects/Plan.md', lastActivityAt: 4 }),
    createConversation('pinned', { title: 'Pinned chat', isPinned: true, lastActivityAt: 3 }),
    createConversation('loose', { title: 'Loose chat', lastActivityAt: 2 }),
    createConversation('archived', { title: 'Old chat', isArchived: true, lastActivityAt: 1 }),
  ];
  const base = {
    organization: 'linked-content', sort: 'last-updated', language: 'en', scope: 'active',
  } as const;

  it('partitions pinned sessions and pinned Linked content out of the session groups', () => {
    const model = deriveSessionListModel(conversations, {
      ...base,
      showPinnedSection: true,
      pinnedLinkedContentPaths: new Set(['Projects/Plan.md']),
    });

    expect(model.pinnedContentSections.map(section => section.conversations.map(({ id }) => id)))
      .toEqual([['plan-a', 'plan-b']]);
    expect(model.pinnedConversations.map(({ id }) => id)).toEqual(['pinned']);
    expect(model.sections.flatMap(section => section.conversations.map(({ id }) => id))).toEqual(['loose']);
    expect(model.groupKeys).toEqual(['content:Projects/Plan.md', 'ungrouped']);
    expect(model.visibleConversationTotal).toBe(4);
  });

  it('keeps group actions on every in-scope session while search narrows the rows', () => {
    const model = deriveSessionListModel(conversations, { ...base, searchQuery: 'review' });

    expect(model.sections.flatMap(section => section.conversations.map(({ id }) => id))).toEqual(['plan-b']);
    expect(model.conversationsByLinkedContent.get('Projects/Plan.md')?.map(({ id }) => id))
      .toEqual(['plan-a', 'plan-b']);
    expect(model.hasSearchTerms).toBe(true);
  });

  it('excludes collapsed groups from the paged total', () => {
    const model = deriveSessionListModel(conversations, {
      ...base,
      isGroupCollapsed: (groupKey: string) => groupKey === 'content:Projects/Plan.md',
    });

    expect(model.visibleConversationTotal).toBe(2);
  });

  it('reports an empty archived search with no group keys for a flat list', () => {
    const model = deriveSessionListModel(conversations, {
      ...base,
      organization: 'list',
      scope: 'archived',
      searchQuery: 'missing',
    });

    expect(model.isEmpty).toBe(true);
    expect(model.hasSearchTerms).toBe(true);
    expect(model.groupKeys).toBeNull();
  });
});

describe('deriveSessionListModel with a projects section', () => {
  function project(id: string, overrides: Partial<ProjectRecord> = {}): ProjectRecord {
    return {
      id, name: `${id} project`, instructions: '', memoryPath: `.claudian/projects/${id}.md`,
      isPinned: false, isArchived: false, createdAt: 1, ...overrides,
    };
  }
  function reader(records: readonly ProjectRecord[]): Pick<ProjectReader, 'list' | 'get'> {
    return {
      list: () => records,
      get: id => records.find(record => record.id === id) ?? null,
    };
  }
  const records = [
    project('alpha', { createdAt: 3 }),
    project('beta', { createdAt: 2, isPinned: true }),
    project('empty', { createdAt: 15 }),
    project('quiet', { createdAt: 40 }),
  ];
  const conversations = [
    createConversation('alpha-new', { title: 'Alpha new', projectId: 'alpha', lastActivityAt: 30, createdAt: 8 }),
    createConversation('beta-chat', { title: 'Beta chat', projectId: 'beta', lastActivityAt: 20 }),
    createConversation('alpha-old', {
      title: 'Alpha old', projectId: 'alpha', lastActivityAt: 10, linkedContentPath: 'Notes/Plan.md', isPinned: true,
    }),
    createConversation('quiet-chat', { title: 'Quiet chat', projectId: 'quiet', lastActivityAt: 12, createdAt: 2 }),
    createConversation('stale', { title: 'Stale member', projectId: 'deleted', lastActivityAt: 25 }),
    createConversation('loose', { title: 'Loose chat', lastActivityAt: 5, linkedContentPath: 'Notes/Plan.md' }),
    createConversation('pinned', { title: 'Pinned chat', isPinned: true, lastActivityAt: 4 }),
    createConversation('archived', { title: 'Old', projectId: 'alpha', isArchived: true, lastActivityAt: 50 }),
  ];
  const base = {
    organization: 'list', sort: 'last-updated', language: 'en', scope: 'active',
    projects: reader(records),
  } as const;
  const ids = (sections: readonly { conversations: readonly ConversationMeta[] }[]) => (
    sections.flatMap(section => section.conversations.map(({ id }) => id))
  );
  const projectRows = (model: ReturnType<typeof deriveSessionListModel>) => (
    (model.projectSections ?? []).map(section => [section.project.id, section.conversations.map(({ id }) => id)])
  );

  it('orders projects pinned first, then by the saved order, with unsaved projects leading', () => {
    // Empty is missing from the saved order, as a project created after the last reorder is.
    const model = deriveSessionListModel(conversations, { ...base, projectOrder: ['quiet', 'alpha', 'beta'] });

    expect(projectRows(model)).toEqual([
      ['beta', ['beta-chat']],
      ['empty', []],
      ['quiet', ['quiet-chat']],
      ['alpha', ['alpha-new', 'alpha-old']],
    ]);
    expect(model.pinnedProjectSections).toEqual([]);
    expect(model.projectSections?.every(section => section.kind === 'project')).toBe(true);
    expect(model.projectSections?.map(section => section.key)).toEqual([
      'project:beta', 'project:empty', 'project:quiet', 'project:alpha',
    ]);
  });

  it('lists a pinned project under Pinned with all its members', () => {
    const pinnedAlpha = records.map(record => (
      record.id === 'alpha' ? { ...record, isPinned: true } : { ...record, isPinned: false }
    ));
    const model = deriveSessionListModel(conversations, {
      ...base, projects: reader(pinnedAlpha), showPinnedSection: true,
    });

    expect(projectRows({ ...model, projectSections: model.pinnedProjectSections })).toEqual([
      // Its pinned member stays with the project instead of joining the pinned sessions.
      ['alpha', ['alpha-new', 'alpha-old']],
    ]);
    expect(projectRows(model).map(([id]) => id)).toEqual(['quiet', 'empty', 'beta']);
    expect(model.pinnedConversations.map(({ id }) => id)).toEqual(['pinned']);
    expect(model.isEmpty).toBe(false);
  });

  it('orders projects newest first without a saved order', () => {
    const model = deriveSessionListModel(conversations, base);

    expect(model.projectSections?.map(section => section.project.id)).toEqual(['beta', 'quiet', 'empty', 'alpha']);
  });

  it('keeps unpinned members out of the session list, but lists pinned members only under Pinned', () => {
    const list = deriveSessionListModel(conversations, { ...base, showPinnedSection: true });
    expect(list.pinnedConversations.map(({ id }) => id)).toEqual(['alpha-old', 'pinned']);
    expect(projectRows(list).find(([id]) => id === 'alpha')).toEqual(['alpha', ['alpha-new']]);
    expect(ids(list.sections)).toEqual(['stale', 'loose']);
    // Pinning keeps the membership: project actions still cover the pinned member.
    expect(list.conversationsByProject.get('alpha')?.map(({ id }) => id)).toEqual(['alpha-new', 'alpha-old']);

    const linked = deriveSessionListModel(conversations, { ...base, organization: 'linked-content' });
    expect(linked.sections.map(section => [section.key, section.conversations.map(({ id }) => id)])).toEqual([
      ['ungrouped', ['stale', 'pinned']],
      ['content:Notes/Plan.md', ['loose']],
    ]);
    expect(linked.conversationsByLinkedContent.get('Notes/Plan.md')?.map(({ id }) => id)).toEqual(['loose']);
    expect(linked.conversationsByProject.get('alpha')?.map(({ id }) => id)).toEqual(['alpha-new', 'alpha-old']);
  });

  it.each([
    ['unpinned', new Set<string>(), []],
    ['pinned', new Set(['Notes/Plan.md']), ['loose']],
  ])('keeps a pinned project member out of its %s Linked content group', (_case, pinnedLinkedContentPaths, pinnedGroupIds) => {
    const model = deriveSessionListModel(conversations, {
      ...base, organization: 'linked-content', showPinnedSection: true, pinnedLinkedContentPaths,
    });

    // The project wins: the member is listed under Pinned on its own, and only project actions cover it.
    expect(model.pinnedConversations.map(({ id }) => id)).toEqual(['alpha-old', 'pinned']);
    expect(ids(model.pinnedContentSections)).toEqual(pinnedGroupIds);
    expect(model.conversationsByLinkedContent.get('Notes/Plan.md')?.map(({ id }) => id)).toEqual(['loose']);
  });

  it('keeps every session in the list without a projects section or in the archive', () => {
    const { projects: _projects, ...withoutProjects } = base;
    const flat = deriveSessionListModel(conversations, withoutProjects);
    expect(flat.projectSections).toBeNull();
    expect(ids(flat.sections)).toHaveLength(conversations.length - 1);

    const archived = deriveSessionListModel(conversations, { ...base, scope: 'archived' });
    expect(archived.projectSections).toBeNull();
    expect(ids(archived.sections)).toEqual(['archived']);
  });

  it('lists an archived project only in the archive, with its archived members', () => {
    const shelved = project('shelved', { isArchived: true, createdAt: 50 });
    const withShelved = { ...base, projects: reader([...records, shelved]) };
    const members = [
      ...conversations,
      createConversation('shelved-chat', { title: 'Shelved chat', projectId: 'shelved', isArchived: true, lastActivityAt: 6 }),
      createConversation('shelved-live', { title: 'Shelved live', projectId: 'shelved', lastActivityAt: 7 }),
    ];

    const active = deriveSessionListModel(members, withShelved);
    expect(projectRows(active).map(([id]) => id)).not.toContain('shelved');
    // An active member of an archived project is listed as a session rather than hidden.
    expect(ids(active.sections)).toContain('shelved-live');
    expect(active.conversationsByProject.has('shelved')).toBe(false);

    const archived = deriveSessionListModel(members, { ...withShelved, scope: 'archived' });
    expect(projectRows(archived)).toEqual([['shelved', ['shelved-chat']]]);
    expect(archived.conversationsByProject.get('shelved')?.map(({ id }) => id)).toEqual(['shelved-chat']);
    // Archived members of an active project stay in the flat archive list.
    expect(ids(archived.sections)).toEqual(['archived']);

    const searched = deriveSessionListModel(members, { ...withShelved, scope: 'archived', searchQuery: 'nothing' });
    expect(searched.projectSections).toBeNull();
  });

  it('shows empty projects while there are no sessions', () => {
    const model = deriveSessionListModel([], base);

    expect(model.projectSections?.map(section => section.project.id)).toEqual(['beta', 'quiet', 'empty', 'alpha']);
    expect(model.isEmpty).toBe(true);
  });

  it('keeps projects with matching members or a matching name while searching', () => {
    const byMember = deriveSessionListModel(conversations, { ...base, searchQuery: 'old' });
    expect(projectRows(byMember)).toEqual([['alpha', ['alpha-old']]]);
    expect(byMember.conversationsByProject.get('alpha')?.map(({ id }) => id)).toEqual(['alpha-new', 'alpha-old']);

    const byName = deriveSessionListModel(conversations, { ...base, searchQuery: 'empty project' });
    expect(projectRows(byName)).toEqual([['empty', []]]);
    expect(byName.isEmpty).toBe(true);
  });

  it('finds a member listed under Pinned by its project name, as its unpinned siblings are', () => {
    const model = deriveSessionListModel(conversations, { ...base, showPinnedSection: true, searchQuery: 'alpha project' });

    expect(projectRows(model)).toEqual([['alpha', ['alpha-new']]]);
    expect(model.pinnedConversations.map(({ id }) => id)).toEqual(['alpha-old']);
  });
});

describe('deriveSessionListModel delegated sessions', () => {
  const spawned = (parentId: string) => ({ origin: { kind: 'session-tool', conversationId: parentId } as const });
  const forked = (parentId: string) => ({ origin: { kind: 'fork', conversationId: parentId } as const });
  const owner = (id: string) => ({
    chatMembership: { phase: 'ready', role: 'orchestrator', orchestratorId: id } as const,
  });
  const worker = (orchestratorId: string) => ({
    chatMembership: { phase: 'ready', role: 'worker', orchestratorId } as const,
  });
  const base = {
    organization: 'linked-content', sort: 'last-updated', language: 'en', scope: 'active', foldLineage: true,
  } as const;
  const rows = (model: ReturnType<typeof deriveSessionListModel>) => (
    model.sections.map(section => [section.key, section.conversations.map(({ id }) => id)])
  );
  const folded = (model: ReturnType<typeof deriveSessionListModel>) => Object.fromEntries(
    [...model.delegatesByRoot].map(([parentId, children]) => [parentId, children.map(({ id }) => id)]),
  );
  function reader(records: readonly ProjectRecord[]): Pick<ProjectReader, 'list' | 'get'> {
    return { list: () => records, get: id => records.find(record => record.id === id) ?? null };
  }
  function project(id: string): ProjectRecord {
    return { id, name: id, instructions: '', memoryPath: `${id}.md`, isPinned: false, isArchived: false, createdAt: 1 };
  }

  it('groups Quick Chat delegates under the linked parent, leaving forks and differently linked sessions separate', () => {
    const model = deriveSessionListModel([
      createConversation('parent', { linkedContentPath: 'Notes/Plan.md', lastActivityAt: 10 }),
      createConversation('agent', { ...spawned('parent'), lastActivityAt: 30 }),
      createConversation('fork', { ...forked('parent'), linkedContentPath: 'Notes/Plan.md', lastActivityAt: 20 }),
      createConversation('own-note', { ...spawned('parent'), linkedContentPath: 'Notes/Other.md', lastActivityAt: 5 }),
    ], base);

    expect(rows(model)).toEqual([
      ['content:Notes/Plan.md', ['parent', 'fork']], ['content:Notes/Other.md', ['own-note']],
    ]);
    expect(folded(model)).toEqual({ parent: ['agent'] });
    expect(model.groupKeys).toEqual(['content:Notes/Plan.md', 'content:Notes/Other.md']);
    expect(model.visibleConversationTotal).toBe(3);
  });

  it('keeps independent tasks separate and groups workers by owner even after their immediate parent disappears', () => {
    const model = deriveSessionListModel([
      createConversation('root', { ...owner('root'), lastActivityAt: 10 }),
      createConversation('next', { ...owner('next'), ...forked('root'), lastActivityAt: 9 }),
      createConversation('child', { ...worker('root'), ...spawned('deleted'), lastActivityAt: 8 }),
      createConversation('nested', { ...worker('next'), ...spawned('archived'), lastActivityAt: 7 }),
      createConversation('archived', { ...worker('next'), ...spawned('next'), isArchived: true }),
      createConversation('ordinary', { ...spawned('root'), lastActivityAt: 6 }),
    ], { ...base, organization: 'list' });

    expect(rows(model)).toEqual([['list', ['root', 'next', 'ordinary']]]);
    expect(folded(model)).toEqual({ root: ['child'], next: ['nested'] });
  });

  it.each(['Quick Chat', 'Experimental Chat'])('lists all %s delegates together under the original chat, ordered by activity', kind => {
    const isTask = kind === 'Experimental Chat';
    const member = isTask ? worker('root') : {};
    const sessions = [
      createConversation('deep', { ...member, ...spawned('nested'), lastActivityAt: 60 }),
      createConversation('nested', { ...member, ...spawned('first'), lastActivityAt: 50 }),
      createConversation('other', { lastActivityAt: 55 }),
      createConversation('sibling', { ...member, ...spawned('root'), lastActivityAt: 30 }),
      createConversation('root', { ...isTask && owner('root'), lastActivityAt: 20 }),
      createConversation('first', { ...member, ...spawned('root'), lastActivityAt: 10 }),
    ];
    const model = deriveSessionListModel(sessions, { ...base, organization: 'list' });
    expect(rows(model)).toEqual([['list', ['root', 'other']]]);
    expect(folded(model)).toEqual({ root: ['deep', 'nested', 'sibling', 'first'] });
  });

  it('leaves sessions with cyclic delegation records visible', () => {
    const model = deriveSessionListModel([
      createConversation('a', { ...spawned('b'), lastActivityAt: 10 }),
      createConversation('b', { ...spawned('a'), lastActivityAt: 9 }),
      createConversation('c', { ...spawned('c'), lastActivityAt: 8 }),
    ], { ...base, organization: 'list' });
    expect(rows(model)).toEqual([['list', ['a', 'b', 'c']]]);
    expect(folded(model)).toEqual({});
  });

  it('keeps Quick Chat delegates visible when pinned, assigned elsewhere or missing a parent', () => {
    const model = deriveSessionListModel([
      createConversation('root', { projectId: 'alpha' }),
      createConversation('child', { ...spawned('root'), projectId: 'alpha' }),
      createConversation('pinned', { ...spawned('root'), projectId: 'alpha', isPinned: true }),
      createConversation('moved', { ...spawned('root'), projectId: 'beta' }),
      createConversation('orphan', { ...spawned('missing') }),
    ], { ...base, organization: 'list', showPinnedSection: true, projects: reader([project('alpha'), project('beta')]) });
    expect(model.projectSections?.map(section => section.conversations.map(({ id }) => id))).toEqual([['root'], ['moved']]);
    expect(model.pinnedConversations.map(({ id }) => id)).toEqual(['pinned']);
    expect(rows(model)).toEqual([['list', ['orphan']]]);
    expect(folded(model)).toEqual({ root: ['child'] });
  });

  it('lists legacy worker forks separately without moving the original group by fork activity', () => {
    const day = 86_400_000;
    const now = 100 * day;
    const model = deriveSessionListModel([
      createConversation('root', { ...owner('root'), lastActivityAt: now - 2 * day }),
      createConversation('child', { ...worker('root'), ...spawned('root'), lastActivityAt: now - 40 * day }),
      createConversation('grandchild', { ...worker('root'), ...forked('child'), lastActivityAt: now - 1 * day }),
      createConversation('plain', { lastActivityAt: now - 3 * day }),
    ], { ...base, organization: 'list', groupByRecency: { now } });

    expect(rows(model)).toEqual([['recency:7d', ['grandchild', 'root', 'plain']]]);
    expect(folded(model)).toEqual({ root: ['child'] });
  });

  it.each([
    ['folds when both are unassigned', {}, {}, true],
    ['keeps a row until the worker resolves its owner', {}, { chatMembership: { phase: 'pending', role: 'worker' } }, false],
    ['keeps a row when the session with the old owner ID is ordinary', { chatMembership: undefined }, {}, false],
    ['keeps a row when the parent is archived', { isArchived: true }, {}, false],
    ['keeps a row when the parent was deleted', null, {}, false],
    ['keeps a row when the child is pinned', {}, { isPinned: true }, false],
    ['folds when both share a project', { projectId: 'alpha' }, { projectId: 'alpha' }, true],
    ['keeps a row when the child left the parent\'s project', { projectId: 'alpha' }, {}, false],
    ['keeps a row when the child joined another project', { projectId: 'alpha' }, { projectId: 'beta' }, false],
  ] as const)('%s', (_case, parentOverrides, childOverrides, folds) => {
    const model = deriveSessionListModel([
      ...(parentOverrides ? [createConversation('parent', { ...owner('parent'), lastActivityAt: 10, ...parentOverrides })] : []),
      createConversation('child', { ...worker('parent'), ...spawned('parent'), lastActivityAt: 5, ...childOverrides }),
    ], { ...base, organization: 'list', showPinnedSection: true, projects: reader([project('alpha'), project('beta')]) });

    const listedIds = [
      ...model.pinnedConversations,
      ...model.sections.flatMap(section => section.conversations),
      ...(model.projectSections ?? []).flatMap(section => section.conversations),
    ].map(({ id }) => id);
    expect(folded(model)).toEqual(folds ? { parent: ['child'] } : {});
    expect(listedIds.includes('child')).toBe(!folds);
  });

  it('folds within one top-level section: in a project, but never out of the session list into Pinned', () => {
    const model = deriveSessionListModel([
      createConversation('member', { ...owner('member'), projectId: 'alpha', lastActivityAt: 10 }),
      createConversation('member-agent', { ...worker('member'), ...spawned('member'), projectId: 'alpha', lastActivityAt: 9 }),
      createConversation('pinned', { ...owner('pinned'), isPinned: true, lastActivityAt: 8 }),
      createConversation('pinned-fork', { ...forked('pinned'), lastActivityAt: 7 }),
      createConversation('pinned-member', { ...owner('pinned-member'), projectId: 'alpha', isPinned: true, lastActivityAt: 6 }),
      createConversation('member-of-pinned', { ...worker('pinned-member'), ...spawned('pinned-member'), projectId: 'alpha', lastActivityAt: 5 }),
    ], { ...base, organization: 'list', showPinnedSection: true, projects: reader([project('alpha')]) });

    expect(model.projectSections?.map(section => section.conversations.map(({ id }) => id)))
      .toEqual([['member', 'member-of-pinned']]);
    expect(model.pinnedConversations.map(({ id }) => id)).toEqual(['pinned', 'pinned-member']);
    expect(rows(model)).toEqual([['list', ['pinned-fork']]]);
    expect(folded(model)).toEqual({ member: ['member-agent'] });
  });

  it('places a fold by its newest session, in order and across recency groups', () => {
    const day = 86_400_000;
    const now = 100 * day;
    const model = deriveSessionListModel([
      createConversation('old-parent', { ...owner('old-parent'), lastActivityAt: now - 40 * day }),
      createConversation('busy-worker', { ...worker('old-parent'), ...spawned('removed-worker'), lastActivityAt: now - day / 2 }),
      createConversation('yesterday', { lastActivityAt: now - day }),
      createConversation('also-old', { lastActivityAt: now - 41 * day }),
    ], { ...base, organization: 'list', groupByRecency: { now } });

    expect(rows(model)).toEqual([['recency:7d', ['old-parent', 'yesterday']], ['recency:older', ['also-old']]]);
    expect(folded(model)).toEqual({ 'old-parent': ['busy-worker'] });
  });

  it('lists every session as its own row on a surface without worker groups', () => {
    const model = deriveSessionListModel([
      createConversation('parent', { ...owner('parent'), lastActivityAt: 10 }),
      createConversation('child', { ...worker('parent'), ...spawned('parent'), lastActivityAt: 5 }),
    ], { ...base, organization: 'list', foldLineage: undefined });

    expect(rows(model)).toEqual([['list', ['parent', 'child']]]);
    expect(model.delegatesByRoot.size).toBe(0);
  });

  it('compares live project membership in the archive, where active projects are not listed', () => {
    const model = deriveSessionListModel([
      createConversation('parent', { ...owner('parent'), projectId: 'alpha', isArchived: true, lastActivityAt: 10 }),
      createConversation('other-project', { ...worker('parent'), ...spawned('parent'), projectId: 'beta', isArchived: true, lastActivityAt: 9 }),
      createConversation('same-project', { ...worker('parent'), ...spawned('parent'), projectId: 'alpha', isArchived: true, lastActivityAt: 8 }),
    ], { ...base, organization: 'list', scope: 'archived', projects: reader([project('alpha'), project('beta')]) });

    expect(rows(model)).toEqual([['list', ['parent', 'other-project']]]);
    expect(folded(model)).toEqual({ parent: ['same-project'] });
  });

  it.each(['active', 'archived'] as const)('skips an intermediate in the opposite archive scope (%s)', scope => {
    const isArchived = scope === 'archived';
    const model = deriveSessionListModel([
      createConversation('root', { isArchived }),
      createConversation('middle', { ...spawned('root'), isArchived: !isArchived }),
      createConversation('grandchild', { ...spawned('middle'), isArchived }),
      createConversation('fork', { ...forked('root'), isArchived: !isArchived }),
      createConversation('fork-child', { ...spawned('fork'), isArchived }),
      createConversation('loop-a', { ...spawned('loop-b'), isArchived: !isArchived }),
      createConversation('loop-b', { ...spawned('loop-a'), isArchived: !isArchived }),
      createConversation('off-loop', { ...spawned('loop-a'), isArchived }),
    ], { ...base, organization: 'list', scope });
    expect(folded(model)).toEqual({ root: ['grandchild'] });
    expect(model.sections.flatMap(section => section.conversations.map(row => row.id)).sort())
      .toEqual(['fork-child', 'off-loop', 'root']);
  });

  it('lists every match as its own row while searching', () => {
    const model = deriveSessionListModel([
      createConversation('parent', { ...owner('parent'), title: 'Task parent', lastActivityAt: 10 }),
      createConversation('child', { ...worker('parent'), ...spawned('parent'), title: 'Task child', lastActivityAt: 5 }),
    ], { ...base, organization: 'list', searchQuery: 'task' });

    expect(rows(model)).toEqual([['list', ['parent', 'child']]]);
    expect(folded(model)).toEqual({ parent: ['child'] });
  });
});
