// @test-ci {"native":true}
/** @vitest-environment jsdom */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { axe } from '@test/helpers/accessibility';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { App, Keymap, Notice, TFile, TFolder, WorkspaceLeaf } from 'obsidian';

import { registerFileLinkHandler } from '@/utils/fileLink';

function pendingOperation() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// Let detached async continuations and host rejection delivery run before absence checks.
async function nextTurn() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.mocked(Notice).mockClear();
});

describe('registerFileLinkHandler', () => {
  it.each([
    ['data-href="note#section" href="note"', 'note#section'],
    ['href="note^block"', 'note^block'],
  ])('opens the delegated target and removes the handler: %s', async (attributes, expectedTarget) => {
    const base = new App();
    const app = Object.assign(base, {
      metadataCache: Object.assign(base.metadataCache, { getFirstLinkpathDest: vi.fn<App['metadataCache']['getFirstLinkpathDest']>().mockReturnValue(null) }),
      workspace: Object.assign(base.workspace, { openLinkText: vi.fn<App['workspace']['openLinkText']>().mockResolvedValue(undefined) }),
    });
    const container = document.createElement('div');
    container.innerHTML = `<a class="internal-link" ${attributes}><span>Note</span></a>`;
    document.body.appendChild(container);
    const link = within(container).getByRole('link', { name: 'Note' });
    const cleanup = registerFileLinkHandler(app, container);
    try {
      expect(fireEvent.click(link.firstElementChild!)).toBe(false);
      expect(app.workspace.openLinkText).toHaveBeenCalledWith(expectedTarget, '', 'tab');
      await nextTurn();
      expect(Notice).not.toHaveBeenCalled();
      cleanup();
      // Prevent jsdom navigation after the application handler has been removed.
      link.addEventListener('click', (event) => event.preventDefault(), { once: true });
      fireEvent.click(link);
      await nextTurn();
      expect(app.workspace.openLinkText).toHaveBeenCalledTimes(1);
      expect(Notice).not.toHaveBeenCalled();
    } finally {
      cleanup();
      container.remove();
    }
  });

  it.each([
    ['open', false],
    ['open', true],
    ['reveal', false],
    ['reveal', true],
  ] as const)('reports a failed %s once and allows retry (pending: %s)', async (operation, delayed) => {
    const failure = new Error('PRIVATE_WORKSPACE_PATH:/private/vault/secret.md');
    const pending = pendingOperation();
    const fail = () => delayed ? pending.promise : Promise.reject(failure);
    const existingLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => ({}),

      getViewState: () => ({ type: 'markdown', state: { file: 'Notes/Plan.md' } }),
      setEphemeralState: vi.fn(),
    });
    const otherLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => ({}),

      getViewState: () => ({ type: 'markdown', state: { file: 'Archive/Plan.md' } }),
    });
    const base = new App();
    const app = Object.assign(base, {
      metadataCache: Object.assign(base.metadataCache, {
        getFirstLinkpathDest: vi.fn<App['metadataCache']['getFirstLinkpathDest']>().mockReturnValue(operation === 'reveal' ? Object.assign(new TFile(), { path: 'Notes/Plan.md' }) : null),
      }),
      workspace: Object.assign(base.workspace, {
        iterateAllLeaves: (visit: (leaf: WorkspaceLeaf) => void) => [otherLeaf, existingLeaf].forEach(visit),
        openLinkText: vi.fn<App['workspace']['openLinkText']>().mockResolvedValue(undefined),
        revealLeaf: vi.fn<App['workspace']['revealLeaf']>().mockResolvedValue(undefined),
      }),
    });
    const activate = operation === 'open' ? app.workspace.openLinkText : app.workspace.revealLeaf;
    activate.mockImplementationOnce(fail);
    const container = document.createElement('div');
    container.innerHTML = '<a class="claudian-file-link" href="Notes/Plan.md" data-href="Notes/Plan.md#Heading"><span>Plan</span></a>';
    document.body.appendChild(container);
    const link = within(container).getByRole('link', { name: 'Plan' });
    const cleanup = registerFileLinkHandler(app, container);
    try {
      expect(fireEvent.click(link.firstElementChild!)).toBe(false);
      expect(activate).toHaveBeenCalledTimes(1);
      expect(app.metadataCache.getFirstLinkpathDest).toHaveBeenCalledWith('Notes/Plan.md', '');
      expect(activate.mock.calls).toEqual([
        operation === 'open' ? ['Notes/Plan.md#Heading', '', 'tab'] : [existingLeaf],
      ]);
      await nextTurn();
      expect(Notice).toHaveBeenCalledTimes(delayed ? 0 : 1);
      expect(existingLeaf.setEphemeralState).not.toHaveBeenCalled();
      if (delayed) {
        pending.reject(failure);
      }
      await waitFor(() => expect(Notice).toHaveBeenCalledTimes(1));
      await nextTurn();
      expect(vi.mocked(Notice).mock.calls).toEqual([['Failed to open file.']]);
      expect(existingLeaf.setEphemeralState).not.toHaveBeenCalled();
      expect(app.workspace.openLinkText).toHaveBeenCalledTimes(operation === 'reveal' ? 0 : 1);

      const retry = pendingOperation();
      activate.mockImplementationOnce(() => retry.promise);
      expect(fireEvent.click(link.firstElementChild!)).toBe(false);
      expect(activate).toHaveBeenCalledTimes(2);
      retry.resolve();
      await nextTurn();
      expect(existingLeaf.setEphemeralState.mock.calls).toEqual(
        operation === 'reveal' ? [[{ focus: true, subpath: '#Heading' }]] : []
      );
      expect(app.workspace.openLinkText).toHaveBeenCalledTimes(operation === 'reveal' ? 0 : 2);
      expect(vi.mocked(Notice).mock.calls).toEqual([['Failed to open file.']]);
      cleanup();
      link.addEventListener('click', event => event.preventDefault(), { once: true });
      fireEvent.click(link.firstElementChild!);
      await nextTurn();
      expect(activate).toHaveBeenCalledTimes(2);
      expect(Notice).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      container.remove();
    }
  });

  it('keeps the connected file link accessible', async () => {
    const container = document.createElement('div');
    container.innerHTML = '<a class="internal-link" href="Notes/Plan.md"><span>Plan</span></a>';
    document.body.appendChild(container);
    try {
      expect(within(container).getByRole('link', { name: 'Plan' })).toBeInstanceOf(HTMLAnchorElement);
      expect((await axe(container)).violations).toEqual([]);
    } finally {
      container.remove();
    }
  });
});

it.each([
  ['claudian-file-link', '', false],
  ['internal-link', '', true],
  ['internal-link', '#Heading', false],
  ['claudian-file-link', '#^block', true],
] as const)('focuses the existing tab for %s with subpath %s (deferred: %s)', async (className, subpath, isDeferred) => {
  const reveal = pendingOperation();
  const existingLeaf = Object.assign(new WorkspaceLeaf(), {
    isDeferred,
    getRoot: () => ({}),

    getViewState: () => ({ type: 'markdown', state: { file: 'Notes/Plan.md' } }),
    setEphemeralState: vi.fn(),
  });
  const otherLeaf = Object.assign(new WorkspaceLeaf(), {
    getRoot: () => ({}),

    getViewState: () => ({ type: 'markdown', state: { file: 'Archive/Plan.md' } }),
  });
  const base = new App();
  const app = Object.assign(base, {
    metadataCache: Object.assign(base.metadataCache, { getFirstLinkpathDest: vi.fn<App['metadataCache']['getFirstLinkpathDest']>().mockReturnValue(Object.assign(new TFile(), { path: 'Notes/Plan.md' })) }),
    workspace: Object.assign(base.workspace, {
      iterateAllLeaves: (visit: (leaf: WorkspaceLeaf) => void) => [otherLeaf, existingLeaf].forEach(visit),
      revealLeaf: vi.fn<App['workspace']['revealLeaf']>().mockReturnValue(reveal.promise),
      openLinkText: vi.fn<App['workspace']['openLinkText']>(),
    }),
  });
  const container = document.createElement('div');
  container.innerHTML = `<a class="${className}" href="Notes/Plan.md" data-href="Notes/Plan.md${subpath}">Plan</a>`;
  document.body.appendChild(container);
  const cleanup = registerFileLinkHandler(app, container);
  try {
    fireEvent.click(within(container).getByRole('link', { name: 'Plan' }));
    await nextTurn();
    expect(existingLeaf.setEphemeralState).not.toHaveBeenCalled();
    expect(Notice).not.toHaveBeenCalled();
    reveal.resolve();
    await waitFor(() => expect(existingLeaf.setEphemeralState).toHaveBeenCalledWith(subpath ? { focus: true, subpath } : { focus: true }));
    expect(app.workspace.revealLeaf).toHaveBeenCalledWith(existingLeaf);
    expect(app.workspace.openLinkText).not.toHaveBeenCalled();
    await nextTurn();
    expect(Notice).not.toHaveBeenCalled();
  } finally {
    cleanup();
    container.remove();
  }
});


it.each([
  ['opens a new tab when only a sidebar pane tracks the note', false],
  ['reveals the editor tab rather than a sidebar pane tracking the same note', true],
] as const)('%s', async (_name, hasEditorTab) => {
  const rootSplit = {};
  const leftSplit = {};
  const rightSplit = {};
  const sidebarLeaves = [
    ['outline', rightSplit],
    ['backlink', leftSplit],
  ].map(([type, root]) => Object.assign(new WorkspaceLeaf(), {
    getRoot: () => root,
    getViewState: () => ({ type, state: { file: 'Notes/Plan.md' } }),
    setEphemeralState: vi.fn(),
  }));
  const editorLeaf = Object.assign(new WorkspaceLeaf(), {
    getRoot: () => rootSplit,

    getViewState: () => ({ type: 'markdown', state: { file: 'Notes/Plan.md' } }),
    setEphemeralState: vi.fn(),
  });
  const leaves = hasEditorTab ? [...sidebarLeaves, editorLeaf] : sidebarLeaves;
  const base = new App();
  const app = Object.assign(base, {
    metadataCache: Object.assign(base.metadataCache, { getFirstLinkpathDest: vi.fn<App['metadataCache']['getFirstLinkpathDest']>().mockReturnValue(Object.assign(new TFile(), { path: 'Notes/Plan.md' })) }),
    workspace: Object.assign(base.workspace, {
      rootSplit, leftSplit, rightSplit,
      iterateAllLeaves: (visit: (leaf: WorkspaceLeaf) => void) => leaves.forEach(visit),
      revealLeaf: vi.fn<App['workspace']['revealLeaf']>().mockResolvedValue(undefined),
      openLinkText: vi.fn<App['workspace']['openLinkText']>().mockResolvedValue(undefined),
    }),
  });
  const container = document.createElement('div');
  container.innerHTML = '<a class="internal-link" href="Notes/Plan.md" data-href="Notes/Plan.md#Heading">Plan</a>';
  document.body.appendChild(container);
  const cleanup = registerFileLinkHandler(app, container);
  try {
    fireEvent.click(within(container).getByRole('link', { name: 'Plan' }));
    await nextTurn();
    expect(vi.mocked(app.workspace.revealLeaf).mock.calls).toEqual(hasEditorTab ? [[editorLeaf]] : []);
    expect(editorLeaf.setEphemeralState.mock.calls).toEqual(hasEditorTab ? [[{ focus: true, subpath: '#Heading' }]] : []);
    expect(vi.mocked(app.workspace.openLinkText).mock.calls).toEqual(hasEditorTab ? [] : [['Notes/Plan.md#Heading', '', 'tab']]);
    for (const leaf of sidebarLeaves) expect(leaf.setEphemeralState).not.toHaveBeenCalled();
    expect(Notice).not.toHaveBeenCalled();
  } finally {
    cleanup();
    container.remove();
  }
});

it.each([
  ['click', { ctrlKey: true }, 'tab'],
  ['click', { ctrlKey: true, altKey: true }, 'split'],
  ['click', { ctrlKey: true, altKey: true, shiftKey: true }, 'window'],
  ['auxclick', { button: 1 }, 'tab'],
] as const)('honors Obsidian pane intent for %s %j instead of revealing an existing note', async (eventType, init, pane) => {
  const leaf = Object.assign(new WorkspaceLeaf(), { getViewState: () => ({ type: 'markdown', state: { file: 'Notes/Target.md' } }), setEphemeralState: vi.fn() });
  const base = new App();
  const app = Object.assign(base, {
    metadataCache: Object.assign(base.metadataCache, { getFirstLinkpathDest: vi.fn<App['metadataCache']['getFirstLinkpathDest']>(() => Object.assign(new TFile(), { path: 'Notes/Target.md' })) }),
    workspace: Object.assign(base.workspace, {
      iterateAllLeaves: (visit: (value: WorkspaceLeaf) => void) => visit(leaf),
      revealLeaf: vi.fn<App['workspace']['revealLeaf']>().mockResolvedValue(undefined), openLinkText: vi.fn<App['workspace']['openLinkText']>().mockResolvedValue(undefined),
    }),
  });
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = '<a class="claudian-file-link" href="Target#Heading">Target</a>';
  const link = within(container).getByRole('link', { name: 'Target' });
  const release = registerFileLinkHandler(app, container, 'Notes/Source.md');
  vi.mocked(Keymap.isModEvent).mockReturnValueOnce(pane);
  try {
    const event = new MouseEvent(eventType, { bubbles: true, cancelable: true, ...init });
    fireEvent(link, event);
    await nextTurn();
    expect(app.workspace.openLinkText).toHaveBeenCalledWith('Target#Heading', 'Notes/Source.md', pane);
    expect(app.workspace.openLinkText).toHaveBeenCalledTimes(1);
    expect(app.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(leaf.setEphemeralState).not.toHaveBeenCalled();
    expect(Keymap.isModEvent).toHaveBeenCalledWith(event);
    expect(event.defaultPrevented).toBe(true);
    release();
    link.addEventListener(eventType, event => event.preventDefault());
    fireEvent(link, new MouseEvent(eventType, { bubbles: true, cancelable: true, ...init }));
    await nextTurn();
    expect(app.workspace.openLinkText).toHaveBeenCalledTimes(1);
  } finally {
    vi.mocked(Keymap.isModEvent).mockReset().mockReturnValue(false);
    release(); container.remove();
  }
});


it('leaves right-button auxiliary clicks to the native context menu', () => {
  const base = new App();
  const app = Object.assign(base, { metadataCache: Object.assign(base.metadataCache, { getFirstLinkpathDest: vi.fn<App['metadataCache']['getFirstLinkpathDest']>(() => null) }), workspace: Object.assign(base.workspace, { openLinkText: vi.fn<App['workspace']['openLinkText']>() }) });
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = '<a class="internal-link" href="Target">Target</a>';
  const release = registerFileLinkHandler(app, container);
  try {
    expect(fireEvent(within(container).getByRole('link', { name: 'Target' }), new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true }))).toBe(true);
    expect(app.workspace.openLinkText).not.toHaveBeenCalled();
    expect(app.metadataCache.getFirstLinkpathDest).not.toHaveBeenCalled();
  } finally { release(); container.remove(); }
});

describe('registerFileLinkHandler file:// links', () => {
  function createVaultFixture() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claudian-file-link-'));
    const vaultDir = path.join(tempRoot, 'Vault');
    const siblingDir = path.join(tempRoot, 'VaultX');
    const outsideDir = path.join(tempRoot, 'Outside');
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, '.obsidian'), { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const rootPlan = path.join(vaultDir, 'Plan.md');
    const nestedPlan = path.join(vaultDir, 'Notes', 'Plan.md');
    const spaceNote = path.join(vaultDir, 'Notes', 'My Note.md');
    const dotDotNote = path.join(vaultDir, '..notes.md');
    const envVarNote = path.join(vaultDir, '$HOME.md');
    const decomposedName = 'Cafe\u0301.md';
    const decomposedNote = path.join(vaultDir, decomposedName);
    const nbspNote = path.join(vaultDir, 'Meeting\u00A0Notes.md');
    const hiddenConfig = path.join(vaultDir, '.obsidian', 'config.json');
    const outsidePlan = path.join(outsideDir, 'Plan.md');
    const siblingPlan = path.join(siblingDir, 'Plan.md');
    for (const file of [rootPlan, nestedPlan, spaceNote, dotDotNote, envVarNote, decomposedNote, nbspNote, hiddenConfig, outsidePlan, siblingPlan]) {
      fs.writeFileSync(file, '# content\n');
    }

    const reservedPrefixNote = process.platform === 'win32' ? null : path.join(vaultDir, 'file:note.md');
    if (reservedPrefixNote) {
      fs.writeFileSync(reservedPrefixNote, '# reserved prefix\n');
    }

    const vaultSymlink = path.join(tempRoot, 'VaultLink');
    const escapingSymlink = path.join(vaultDir, 'Escape.md');
    let symlinksAvailable = true;
    try {
      fs.symlinkSync(vaultDir, vaultSymlink, 'dir');
      fs.symlinkSync(outsidePlan, escapingSymlink, 'file');
    } catch {
      symlinksAvailable = false;
    }

    const cleanup = () => fs.rmSync(tempRoot, { recursive: true, force: true });
    return {
      cleanup,
      decomposedNote,
      dotDotNote,
      envVarNote,
      escapingSymlink,
      hiddenConfig,
      nbspNote,
      nestedPlan,
      outsidePlan,
      reservedPrefixNote,
      rootPlan,
      siblingPlan,
      spaceNote,
      symlinksAvailable,
      vaultDir,
      vaultSymlink,
    };
  }

  function createVaultApp(vaultBasePath: string, indexedFiles: string[], existingLeaves: WorkspaceLeaf[] = []) {
    const files = new Map<string, TFile>();
    const loadedEntries: Array<TFile | TFolder> = [Object.assign(new TFolder(), { path: 'Notes' })];
    for (const filePath of indexedFiles) {
      const basename = path.posix.basename(filePath, path.posix.extname(filePath));
      const extension = path.posix.extname(filePath).replace(/^\./, '');
      const file = Object.assign(new TFile(), { path: filePath, basename, extension });
      files.set(filePath, file);
      loadedEntries.push(file);
    }
    const openedLeaf = Object.assign(new WorkspaceLeaf(), {
      openFile: vi.fn<WorkspaceLeaf['openFile']>().mockResolvedValue(undefined),
    });
    const base = new App();
    Object.defineProperty(base.vault, 'adapter', { value: { basePath: vaultBasePath }, configurable: true });
    vi.spyOn(base.vault, 'getAllLoadedFiles').mockReturnValue(loadedEntries);
    const getAbstractFileByPath = vi.spyOn(base.vault, 'getAbstractFileByPath');
    const app = Object.assign(base, {
      workspace: Object.assign(base.workspace, {
        getLeaf: vi.fn<App['workspace']['getLeaf']>().mockReturnValue(openedLeaf),
        iterateAllLeaves: (visit: (leaf: WorkspaceLeaf) => void) => existingLeaves.forEach(visit),
        openLinkText: vi.fn<App['workspace']['openLinkText']>().mockResolvedValue(undefined),
        revealLeaf: vi.fn<App['workspace']['revealLeaf']>().mockResolvedValue(undefined),
      }),
    });
    return { app, files, getAbstractFileByPath, openedLeaf };
  }

  it('opens the exact root vault TFile at the requested line even from a nested Inline Edit sourcePath', async () => {
    const fixture = createVaultFixture();
    const { app, files, openedLeaf } = createVaultApp(fixture.vaultDir, ['Plan.md', 'Notes/Plan.md']);
    const container = document.body.appendChild(document.createElement('div'));
    const href = `${pathToFileURL(fixture.rootPlan).href}#L10-L20`;
    container.innerHTML = `<a class="external-link" href="${href}"><code>Plan.md</code></a>`;
    const link = within(container).getByRole('link', { name: 'Plan.md' });
    const release = registerFileLinkHandler(app, container, 'Notes/Source.md');
    try {
      expect(fireEvent.click(link.firstElementChild!)).toBe(false);
      await nextTurn();
      expect(app.workspace.getLeaf).toHaveBeenCalledWith('tab');
      expect(openedLeaf.openFile).toHaveBeenCalledWith(files.get('Plan.md'), { eState: { line: 9 } });
      expect(app.workspace.openLinkText).not.toHaveBeenCalled();
      expect(Notice).not.toHaveBeenCalled();
    } finally {
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it.each([
    ['#L1', { eState: { line: 0 } }],
    ['#L12', { eState: { line: 11 } }],
    ['#L10-20', { eState: { line: 9 } }],
    ['#Heading', undefined],
    ['#L0', undefined],
    ['#L999999999999999999999', undefined],
    ['', undefined],
  ] as const)('handles file:// URL fragment %s', async (fragment, expectedState) => {
    const fixture = createVaultFixture();
    const { app, files, openedLeaf } = createVaultApp(fixture.vaultDir, ['Notes/My Note.md']);
    const container = document.body.appendChild(document.createElement('div'));
    const href = `${pathToFileURL(fixture.spaceNote).href}${fragment}`;
    container.innerHTML = `<a class="external-link" href="${href}">My Note</a>`;
    const link = within(container).getByRole('link', { name: 'My Note' });
    const release = registerFileLinkHandler(app, container);
    try {
      expect(fireEvent.click(link)).toBe(false);
      await nextTurn();
      expect(app.workspace.getLeaf).toHaveBeenCalledWith('tab');
      expect(openedLeaf.openFile).toHaveBeenCalledWith(files.get('Notes/My Note.md'), expectedState);
    } finally {
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it('reuses an existing non-sidebar editor leaf for in-vault file:// links and applies 0-based line state after reveal', async () => {
    const fixture = createVaultFixture();
    const reveal = pendingOperation();
    const rootSplit = {};
    const rightSplit = {};
    const sidebarLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => rightSplit,
      getViewState: () => ({ type: 'outline', state: { file: 'Plan.md' } }),
      setEphemeralState: vi.fn(),
    });
    const dockedOutlineLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => rootSplit,
      getViewState: () => ({ type: 'outline', state: { file: 'Plan.md' } }),
      setEphemeralState: vi.fn(),
    });
    const dockedPropertiesLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => rootSplit,
      getViewState: () => ({ type: 'file-properties', state: { file: 'Plan.md' } }),
      setEphemeralState: vi.fn(),
    });
    const editorLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => rootSplit,
      getViewState: () => ({ type: 'markdown', state: { file: 'Plan.md' } }),
      setEphemeralState: vi.fn(),
    });
    const { app, openedLeaf } = createVaultApp(fixture.vaultDir, ['Plan.md'], [sidebarLeaf, dockedOutlineLeaf, dockedPropertiesLeaf, editorLeaf]);
    Object.assign(app.workspace, {
      rootSplit,
      leftSplit: {},
      rightSplit,
      revealLeaf: vi.fn<App['workspace']['revealLeaf']>().mockReturnValue(reveal.promise),
    });
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = `<a class="external-link" href="${pathToFileURL(fixture.rootPlan).href}#L5">Plan</a>`;
    const release = registerFileLinkHandler(app, container);
    try {
      expect(fireEvent.click(within(container).getByRole('link', { name: 'Plan' }).firstChild!)).toBe(false);
      await nextTurn();
      expect(editorLeaf.setEphemeralState).not.toHaveBeenCalled();
      reveal.resolve();
      await waitFor(() => expect(editorLeaf.setEphemeralState).toHaveBeenCalledWith({ focus: true, line: 4 }));
      expect(app.workspace.revealLeaf).toHaveBeenCalledWith(editorLeaf);
      expect(sidebarLeaf.setEphemeralState).not.toHaveBeenCalled();
      expect(dockedOutlineLeaf.setEphemeralState).not.toHaveBeenCalled();
      expect(dockedPropertiesLeaf.setEphemeralState).not.toHaveBeenCalled();
      expect(openedLeaf.openFile).not.toHaveBeenCalled();
    } finally {
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it.each([
    ['click', { ctrlKey: true }, 'tab'],
    ['click', { ctrlKey: true, altKey: true }, 'split'],
    ['click', { ctrlKey: true, altKey: true, shiftKey: true }, 'window'],
    ['auxclick', { button: 1 }, 'tab'],
  ] as const)('honors Obsidian pane intent for file:// %s %j instead of reusing an existing leaf', async (eventType, init, pane) => {
    const fixture = createVaultFixture();
    const existingLeaf = Object.assign(new WorkspaceLeaf(), {
      getRoot: () => ({}),
      getViewState: () => ({ type: 'markdown', state: { file: 'Plan.md' } }),
      setEphemeralState: vi.fn(),
    });
    const { app, files, openedLeaf } = createVaultApp(fixture.vaultDir, ['Plan.md'], [existingLeaf]);
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = `<a class="external-link" href="${pathToFileURL(fixture.rootPlan).href}#L3">Plan</a>`;
    const link = within(container).getByRole('link', { name: 'Plan' });
    const release = registerFileLinkHandler(app, container);
    vi.mocked(Keymap.isModEvent).mockReturnValueOnce(pane);
    try {
      const event = new MouseEvent(eventType, { bubbles: true, cancelable: true, ...init });
      fireEvent(link, event);
      await nextTurn();
      expect(event.defaultPrevented).toBe(true);
      expect(Keymap.isModEvent).toHaveBeenCalledWith(event);
      expect(app.workspace.getLeaf).toHaveBeenCalledWith(pane);
      expect(openedLeaf.openFile).toHaveBeenCalledWith(files.get('Plan.md'), { eState: { line: 2 } });
      expect(app.workspace.revealLeaf).not.toHaveBeenCalled();
      expect(existingLeaf.setEphemeralState).not.toHaveBeenCalled();
    } finally {
      vi.mocked(Keymap.isModEvent).mockReset().mockReturnValue(false);
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it('accepts file://localhost/, literal .. and $HOME filenames, NFD names, and nonbreaking-space names indexed by Obsidian', async () => {
    const fixture = createVaultFixture();
    const { app, files, openedLeaf } = createVaultApp(
      fixture.vaultDir,
      ['Plan.md', '..notes.md', '$HOME.md', 'Caf\u00e9.md', 'Meeting Notes.md'],
    );
    const container = document.body.appendChild(document.createElement('div'));
    const localhostHref = pathToFileURL(fixture.rootPlan).href.replace(/^file:\/\//, 'FILE://localhost');
    const targets: Array<[string, string, string]> = [
      ['Plan', localhostHref, 'Plan.md'],
      ['DotDot', pathToFileURL(fixture.dotDotNote).href, '..notes.md'],
      ['EnvVar', pathToFileURL(fixture.envVarNote).href, '$HOME.md'],
      ['Decomposed', pathToFileURL(fixture.decomposedNote).href, 'Caf\u00e9.md'],
      ['NBSP', pathToFileURL(fixture.nbspNote).href, 'Meeting Notes.md'],
    ];
    const release = registerFileLinkHandler(app, container);
    try {
      for (const [name, href, expectedPath] of targets) {
        container.replaceChildren();
        const anchor = document.createElement('a');
        anchor.className = 'external-link';
        anchor.setAttribute('href', href);
        anchor.textContent = name;
        container.appendChild(anchor);
        expect(fireEvent.click(anchor)).toBe(false);
        await nextTurn();
        expect(openedLeaf.openFile).toHaveBeenLastCalledWith(files.get(expectedPath), undefined);
      }
      expect(openedLeaf.openFile).toHaveBeenCalledTimes(targets.length);
    } finally {
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it('resolves vaults opened through a symlink and rejects an indexed symlink escaping the vault', async () => {
    const fixture = createVaultFixture();
    if (!fixture.symlinksAvailable) {
      fixture.cleanup();
      return;
    }
    const { app, files, openedLeaf } = createVaultApp(fixture.vaultSymlink, ['Plan.md', 'Escape.md']);
    const container = document.body.appendChild(document.createElement('div'));
    const release = registerFileLinkHandler(app, container);
    const outcomes: Array<[string, boolean]> = [];
    let currentLabel = '';
    const suppressNavigation = (event: MouseEvent) => {
      outcomes.push([currentLabel, event.defaultPrevented]);
      event.preventDefault();
    };
    document.body.addEventListener('click', suppressNavigation);
    try {
      const inVault = document.createElement('a');
      inVault.className = 'external-link';
      inVault.setAttribute('href', pathToFileURL(fixture.rootPlan).href);
      inVault.textContent = 'InVault';
      container.appendChild(inVault);
      currentLabel = 'in-vault';
      inVault.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

      const escaping = document.createElement('a');
      escaping.className = 'external-link';
      escaping.setAttribute('href', pathToFileURL(fixture.escapingSymlink).href);
      escaping.textContent = 'Escape';
      container.appendChild(escaping);
      currentLabel = 'escaping';
      escaping.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

      await nextTurn();
      expect(outcomes).toEqual([['in-vault', true], ['escaping', false]]);
      expect(openedLeaf.openFile).toHaveBeenCalledTimes(1);
      expect(openedLeaf.openFile).toHaveBeenCalledWith(files.get('Plan.md'), undefined);
    } finally {
      document.body.removeEventListener('click', suppressNavigation);
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it('leaves outside-vault, non-indexed, reserved file: prefix, remote-host, query, trailing-slash, and malformed links uncanceled', async () => {
    const fixture = createVaultFixture();
    const { app, getAbstractFileByPath, openedLeaf } = createVaultApp(fixture.vaultDir, ['Plan.md', 'Notes/Plan.md']);
    // Model Obsidian's external-file fallback when a relative lookup begins with `file:`.
    const baseLookup = getAbstractFileByPath.getMockImplementation();
    getAbstractFileByPath.mockImplementation((candidate: string) => {
      if (/^file:/i.test(candidate)) return Object.assign(new TFile(), { path: candidate, basename: 'external' });
      return baseLookup ? baseLookup.call(app.vault, candidate) : app.vault.getAllLoadedFiles().find(f => f.path === candidate) ?? null;
    });
    const container = document.body.appendChild(document.createElement('div'));
    const cases: Array<[string, string, boolean]> = [
      ['outside file with same basename', pathToFileURL(fixture.outsidePlan).href, false],
      ['sibling vault prefix', pathToFileURL(fixture.siblingPlan).href, false],
      ['unindexed hidden config in vault', pathToFileURL(fixture.hiddenConfig).href, true],
      ['folder inside vault', pathToFileURL(path.join(fixture.vaultDir, 'Notes')).href, true],
      ['vault root', pathToFileURL(fixture.vaultDir).href, false],
      ['missing file inside vault', pathToFileURL(path.join(fixture.vaultDir, 'Missing.md')).href, false],
      ['query string on vault file', `${pathToFileURL(fixture.rootPlan).href}?raw=1`, false],
      ['trailing slash on vault file', `${pathToFileURL(fixture.rootPlan).href}/`, false],
      ['remote host UNC-style file URL', 'file://server/share/Plan.md', false],
      ['malformed percent encoding', 'file:///%ZZ', false],
      ['non-file external link', 'https://example.com/Plan.md', false],
    ];
    if (fixture.reservedPrefixNote) {
      cases.push(['reserved file: prefix in vault', pathToFileURL(fixture.reservedPrefixNote).href, false]);
    }
    const release = registerFileLinkHandler(app, container);
    // Capture whether the handler prevented default before suppressing jsdom's unimplemented navigation.
    const outcomes: Array<[string, boolean, boolean]> = [];
    let currentLabel = '';
    const suppressNavigation = (event: MouseEvent) => {
      outcomes.push([currentLabel, event.defaultPrevented, getAbstractFileByPath.mock.calls.length > 0]);
      event.preventDefault();
    };
    document.body.addEventListener('click', suppressNavigation);
    try {
      for (const [label, href] of cases) {
        getAbstractFileByPath.mockClear();
        container.replaceChildren();
        const anchor = document.createElement('a');
        anchor.className = 'external-link';
        anchor.setAttribute('href', href);
        anchor.textContent = label;
        container.appendChild(anchor);
        currentLabel = label;
        anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      expect(outcomes).toEqual(cases.map(([label, , expectsVaultLookup]) => [label, false, expectsVaultLookup]));
      await nextTurn();
      expect(app.workspace.getLeaf).not.toHaveBeenCalled();
      expect(openedLeaf.openFile).not.toHaveBeenCalled();
      expect(app.workspace.openLinkText).not.toHaveBeenCalled();
      expect(app.workspace.revealLeaf).not.toHaveBeenCalled();
      expect(Notice).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener('click', suppressNavigation);
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it('leaves right-button auxclick on an in-vault file:// link uncanceled', () => {
    const fixture = createVaultFixture();
    const { app, openedLeaf } = createVaultApp(fixture.vaultDir, ['Plan.md']);
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = `<a class="external-link" href="${pathToFileURL(fixture.rootPlan).href}">Plan</a>`;
    const release = registerFileLinkHandler(app, container);
    try {
      expect(fireEvent(
        within(container).getByRole('link', { name: 'Plan' }),
        new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true }),
      )).toBe(true);
      expect(openedLeaf.openFile).not.toHaveBeenCalled();
    } finally {
      release();
      container.remove();
      fixture.cleanup();
    }
  });

  it('honors already-prevented click events and reports a generic notice once on openFile failure with retry', async () => {
    const fixture = createVaultFixture();
    const { app, files, openedLeaf } = createVaultApp(fixture.vaultDir, ['Plan.md']);
    openedLeaf.openFile
      .mockRejectedValueOnce(new Error(`PRIVATE_PATH:${fixture.rootPlan}`))
      .mockResolvedValueOnce(undefined);
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = `<a class="external-link" href="${pathToFileURL(fixture.rootPlan).href}">Plan</a>`;
    const link = within(container).getByRole('link', { name: 'Plan' });
    const release = registerFileLinkHandler(app, container);
    try {
      const preventedEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
      preventedEvent.preventDefault();
      link.dispatchEvent(preventedEvent);
      await nextTurn();
      expect(openedLeaf.openFile).not.toHaveBeenCalled();

      expect(fireEvent.click(link)).toBe(false);
      await waitFor(() => expect(Notice).toHaveBeenCalledTimes(1));
      expect(vi.mocked(Notice).mock.calls).toEqual([['Failed to open file.']]);

      expect(fireEvent.click(link)).toBe(false);
      await nextTurn();
      expect(openedLeaf.openFile).toHaveBeenCalledTimes(2);
      expect(openedLeaf.openFile).toHaveBeenLastCalledWith(files.get('Plan.md'), undefined);
      expect(Notice).toHaveBeenCalledTimes(1);
    } finally {
      release();
      container.remove();
      fixture.cleanup();
    }
  });
});
