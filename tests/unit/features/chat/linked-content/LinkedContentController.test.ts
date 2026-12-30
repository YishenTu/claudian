import { createFile, createFolder } from '@test/helpers/vaultEntries';
import type { TFile, TFolder } from 'obsidian';
import type { Mock } from 'vitest';

import {
  LinkedContentController,
  type LinkedContentControllerOptions,
} from '@/features/chat/linked-content/LinkedContentController';



function createHarness(initialFiles: Array<TFile | TFolder> = []) {
  const entries = new Map(initialFiles.map(entry => [entry.path || '.', entry]));
  let activeFile: TFile | null = null;
  const app = {
    vault: {
      getRoot: vi.fn(() => createFolder('')),
      getAbstractFileByPath: vi.fn((path: string) => entries.get(path) ?? null),
    },
    workspace: {
      getActiveFile: vi.fn(() => activeFile),
      getLeaf: vi.fn(() => ({ openFile: vi.fn().mockResolvedValue(undefined) })),
      getLeavesOfType: vi.fn(() => []),
      getLeftLeaf: vi.fn(() => null),
      revealLeaf: vi.fn().mockResolvedValue(undefined),
    },
    metadataCache: {
      getFileCache: vi.fn(() => null),
    },
  };
  const options: LinkedContentControllerOptions = {
    app: app as never,
    getExcludedTags: () => [],
  };

  return {
    app,
    controller: new LinkedContentController(options),
    entries,
    setActiveFile(file: TFile | null) {
      activeFile = file;
    },
  };
}

describe('LinkedContentController', () => {
  it('follows eligible active Notes only in auto-draft and keeps explicit choices sticky', () => {
    const first = createFile('Notes/First.md');
    const second = createFile('Notes/Second.md');
    const folder = createFolder('Projects');
    const harness = createHarness([first, second, folder]);

    harness.setActiveFile(first);
    harness.controller.resetAutoDraft();
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'auto-draft',
      path: 'Notes/First.md',
    });

    harness.controller.selectExplicit('Projects');
    harness.controller.handleActiveFileChanged(second, true);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'explicit-draft',
      path: 'Projects',
    });

    harness.controller.selectExplicit(null);
    harness.controller.handleActiveFileChanged(first, true);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'explicit-draft',
      path: null,
    });

    harness.controller.resetAutoDraft();
    harness.controller.handleActiveFileChanged(second, false);
    expect(harness.controller.getSnapshot().path).toBe('Notes/First.md');
  });

  it('reopens any editable draft to the active Note', () => {
    const stale = createFile('Notes/Stale.md');
    const note = createFile('Notes/Focus.md');
    const harness = createHarness([stale, note, createFolder('Projects')]);
    harness.setActiveFile(stale);
    harness.controller.resetAutoDraft();
    harness.setActiveFile(note);
    harness.controller.reopenAutoDraft();
    expect(harness.controller.getSnapshot()).toEqual({ mode: 'auto-draft', path: 'Notes/Focus.md' });

    harness.controller.selectExplicit('Projects');
    harness.controller.reopenAutoDraft();
    expect(harness.controller.getSnapshot()).toEqual({ mode: 'auto-draft', path: 'Notes/Focus.md' });

    harness.controller.selectExplicit(null);
    harness.controller.reopenAutoDraft();
    expect(harness.controller.getSnapshot()).toEqual({ mode: 'auto-draft', path: 'Notes/Focus.md' });

    harness.controller.selectExplicit(null);
    const token = harness.controller.beginSubmission();
    harness.controller.reopenAutoDraft();
    harness.controller.commitSubmission(token);
    expect(harness.controller.getSnapshot()).toEqual({ mode: 'locked', path: null });
  });

  it('normalizes every explicit selection through the core Linked content codec', () => {
    const harness = createHarness();

    expect(() => harness.controller.selectExplicit('../outside')).toThrow('Invalid Linked content path');
    expect(harness.controller.getSnapshot()).toEqual({ mode: 'auto-draft', path: null });

    harness.controller.selectExplicit('Projects\\Research//./Plan.md');
    expect(harness.controller.getSnapshot().path).toBe('Projects/Research/Plan.md');
    expect(() => harness.controller.selectExplicit('.')).toThrow('Invalid Linked content path');
    expect(() => harness.controller.lock('../outside')).toThrow('Invalid Linked content path');
    expect(harness.controller.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects/Research/Plan.md' });
  });

  it('defaults only eligible Markdown Notes and respects excluded tags', () => {
    const markdown = createFile('Notes/Private.md');
    const image = createFile('Images/Diagram.png');
    const harness = createHarness([markdown, image]);
    (harness.app.metadataCache.getFileCache as Mock).mockReturnValue({
      tags: [{ tag: '#private' }],
    });
    const excludedController = new LinkedContentController({
      app: harness.app as never,
      getExcludedTags: () => ['private'],
    });

    harness.setActiveFile(markdown);
    excludedController.handleActiveFileChanged(markdown, true);
    expect(excludedController.getSnapshot().path).toBeNull();

    excludedController.handleActiveFileChanged(image, true);
    expect(excludedController.getSnapshot().path).toBeNull();
  });

  it.each([
    ['inline', { tags: [{ tag: '#PrIvAtE' }] }, 'private'],
    ['frontmatter list', { frontmatter: { tags: ['Private'] } }, '#PRIVATE'],
    ['frontmatter string', { frontmatter: { tags: 'PRIVATE' } }, 'private'],
  ])('excludes case variants of %s tags before freezing submission', (_kind, cache, excludedTag) => {
    const markdown = createFile('Notes/Private.md');
    const harness = createHarness([markdown]);
    (harness.app.metadataCache.getFileCache as Mock).mockReturnValue({ tags: [] });
    const controller = new LinkedContentController({
      app: harness.app as never,
      getExcludedTags: () => [excludedTag],
    });
    harness.setActiveFile(markdown);
    controller.resetAutoDraft();
    expect(controller.getSnapshot().path).toBe(markdown.path);

    (harness.app.metadataCache.getFileCache as Mock).mockReturnValue(cache);
    controller.handleActiveFileMetadataChanged(markdown);

    expect(controller.getSnapshot()).toEqual({ mode: 'auto-draft', path: null });
    expect(controller.beginSubmission()).toEqual({});
  });

  it('waits for metadata before auto-linking when excluded tags are configured', () => {
    const markdown = createFile('Notes/Startup.md');
    const harness = createHarness([markdown]);
    let cache: unknown = null;
    (harness.app.metadataCache.getFileCache as Mock).mockImplementation(() => cache);
    const controller = new LinkedContentController({
      app: harness.app as never,
      getExcludedTags: () => ['private'],
    });

    harness.setActiveFile(markdown);
    controller.resetAutoDraft();

    expect(controller.getSnapshot().path).toBeNull();

    cache = { tags: [] };
    controller.handleActiveFileMetadataChanged(markdown);

    expect(controller.getSnapshot().path).toBe('Notes/Startup.md');
  });

  it('unloads the auto-linked active Note when metadata gains an excluded tag', () => {
    const markdown = createFile('Notes/Public.md');
    const harness = createHarness([markdown]);
    let cache: unknown = { tags: [] };
    (harness.app.metadataCache.getFileCache as Mock).mockImplementation(() => cache);
    const controller = new LinkedContentController({
      app: harness.app as never,
      getExcludedTags: () => ['private'],
    });

    harness.setActiveFile(markdown);
    controller.resetAutoDraft();
    expect(controller.getSnapshot().path).toBe('Notes/Public.md');

    cache = { tags: [{ tag: '#private' }] };
    controller.handleActiveFileMetadataChanged(markdown);

    expect(controller.getSnapshot().path).toBeNull();
  });

  it('creates one immutable path token and locks only after durable creation', () => {
    const harness = createHarness([createFolder('Projects')]);
    harness.controller.selectExplicit('Projects');

    const token = harness.controller.beginSubmission();
    expect(Object.isFrozen(token)).toBe(true);
    expect(token).toEqual({ path: 'Projects' });
    expect(harness.controller.getSnapshot().mode).toBe('submitting');
    expect(() => harness.controller.selectExplicit(null)).toThrow(
      'Linked content cannot be changed while submitting',
    );

    harness.controller.commitSubmission(token);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'locked',
      path: 'Projects',
    });
  });

  it('restores the exact draft after create failure', () => {
    const note = createFile('Notes/Draft.md');
    const harness = createHarness([note]);
    harness.setActiveFile(note);
    harness.controller.resetAutoDraft();

    const autoToken = harness.controller.beginSubmission();
    harness.controller.rollbackSubmission(autoToken);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'auto-draft',
      path: 'Notes/Draft.md',
    });

    harness.controller.selectExplicit(null);
    const noneToken = harness.controller.beginSubmission();
    harness.controller.rollbackSubmission(noneToken);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'explicit-draft',
      path: null,
    });
  });

  it('queues rename and delete without mutating the outgoing token, then converges on success', () => {
    const original = createFolder('Projects/Old');
    const harness = createHarness([original]);
    harness.controller.selectExplicit(original.path);
    const token = harness.controller.beginSubmission();

    harness.controller.handleRenamed('Projects/Old', 'Projects/New', true);
    harness.controller.handleDeleted('Projects/New', true);
    expect(token.path).toBe('Projects/Old');
    expect(harness.controller.getSnapshot().path).toBe('Projects/Old');

    harness.entries.delete('Projects/Old');
    harness.controller.commitSubmission(token);
    expect(harness.controller.getSnapshot()).toEqual({
      mode: 'locked',
      path: 'Projects/New',
    });
  });

  it('replays queued events into a restored draft after create failure', () => {
    const harness = createHarness([createFolder('Projects/Old')]);
    harness.controller.selectExplicit('Projects/Old');
    const renameToken = harness.controller.beginSubmission();
    harness.controller.handleRenamed('Projects/Old', 'Projects/New', true);
    harness.controller.rollbackSubmission(renameToken);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'explicit-draft',
      path: 'Projects/New',
    });

    const deleteToken = harness.controller.beginSubmission();
    harness.controller.handleDeleted('Projects/New', true);
    harness.controller.rollbackSubmission(deleteToken);
    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'explicit-draft',
      path: null,
    });
  });

  it('rewrites draft and locked descendants while preserving the locked path after deletion', () => {
    const file = createFile('Projects/Old/Plan.md');
    const harness = createHarness([file]);
    harness.controller.selectExplicit(file.path);

    harness.controller.handleRenamed('Projects/Old', 'Projects/New', true);
    expect(harness.controller.getSnapshot().path).toBe('Projects/New/Plan.md');

    harness.controller.lock('Projects/New/Plan.md');
    harness.controller.handleDeleted('Projects/New', true);
    harness.entries.delete(file.path);
    expect(harness.controller.getSnapshot()).toEqual({
      mode: 'locked',
      path: 'Projects/New/Plan.md',
    });

    const restored = createFile('Projects/New/Plan.md');
    harness.entries.set(restored.path, restored);
    harness.controller.handleCreated(restored.path);
    expect(harness.controller.getSnapshot()).toEqual({
      mode: 'locked',
      path: 'Projects/New/Plan.md',
    });
  });

  it.each([
    { tags: ['private'], excluded: ['private'], expected: { mode: 'auto-draft', path: 'Next.md' } },
    { tags: [], excluded: ['private'], expected: { mode: 'explicit-draft', path: null } },
    { tags: [], excluded: [], expected: { mode: 'explicit-draft', path: null } },
  ].flatMap(item => [false, true].map(rollback => ({ ...item, rollback }))))(
    'preserves the automatic link decision after deletion with $tags and exclusions $excluded (rollback $rollback)',
    ({ tags, excluded, rollback, expected }) => {
      const current = createFile('Current.md');
      const next = createFile('Next.md');
      const h = createHarness([current, next]);
      (h.app.metadataCache.getFileCache as Mock).mockImplementation(file => ({
        frontmatter: { tags: file === current ? tags : [] },
      }));
      const controller = new LinkedContentController({ app: h.app as never, getExcludedTags: () => excluded });
      controller.handleActiveFileChanged(current, true);
      expect(controller.getSnapshot().path).toBe(tags.length ? null : current.path);
      const token = rollback ? controller.beginSubmission() : null;
      h.entries.delete(current.path);
      controller.handleDeleted(current.path);
      if (token) controller.rollbackSubmission(token);
      controller.handleActiveFileChanged(next, true);
      expect(controller.getSnapshot()).toEqual(expected);
    },
  );

  it('turns a directly deleted draft target into sticky explicit None', () => {
    const harness = createHarness([createFolder('Projects')]);
    harness.controller.selectExplicit('Projects');

    harness.controller.handleDeleted('Projects', true);

    expect(harness.controller.getSnapshot()).toMatchObject({
      mode: 'explicit-draft',
      path: null,
    });
  });

  it('locks an existing conversation without linked content', () => {
    const harness = createHarness();

    harness.controller.lock(undefined);

    expect(harness.controller.getSnapshot()).toMatchObject({ mode: 'locked', path: null });
  });

  it('ignores stale calls after destruction and rejects stale submission tokens', () => {
    const harness = createHarness();
    harness.controller.selectExplicit('Notes/One.md');
    const token = harness.controller.beginSubmission();
    harness.controller.rollbackSubmission(token);
    const nextToken = harness.controller.beginSubmission();

    expect(() => harness.controller.commitSubmission(token)).toThrow('Stale Linked content submission');

    harness.controller.destroy();
    harness.controller.handleRenamed('Notes/One.md', 'Notes/Two.md');
    expect(() => harness.controller.commitSubmission(nextToken)).toThrow(
      'Linked content controller is destroyed',
    );
  });
});
