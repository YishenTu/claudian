import { createFile, createFolder } from '@test/helpers/vaultEntries';
import { App, FileView, Notice, type TAbstractFile, type TFile, type WorkspaceLeaf } from 'obsidian';

import { openVaultContent } from '@/features/chat/linked-content/openVaultContent';

const noticeMessages = () => vi.mocked(Notice).mock.calls.map(call => String(call[0]));

beforeEach(() => { vi.mocked(Notice).mockClear(); });

function fileViewLeaf(file: TFile): WorkspaceLeaf {
  const view = Object.assign(Object.create(FileView.prototype) as FileView, { file });
  return { view } as unknown as WorkspaceLeaf;
}

/** The host's editor leaves and Files view, with the ports each case replaces. */
function setup(entries: TAbstractFile[], rootLeaves: WorkspaceLeaf[] = []) {
  const app = new App();
  const openFile = vi.fn(async () => undefined);
  const revealInFolder = vi.fn(async () => undefined);
  const setViewState = vi.fn(async () => undefined);
  const explorerLeaf = { view: { revealInFolder }, setViewState } as unknown as WorkspaceLeaf;
  app.vault.getAbstractFileByPath = path => entries.find(entry => entry.path === path) ?? null;
  const workspace = Object.assign(app.workspace, {
    getLeaf: vi.fn(() => ({ openFile })),
    getLeavesOfType: vi.fn((type: string) => (type === 'file-explorer' ? [explorerLeaf] : [])),
    getLeftLeaf: vi.fn(() => explorerLeaf),
    iterateRootLeaves: (callback: (leaf: WorkspaceLeaf) => void) => { rootLeaves.forEach(callback); },
    revealLeaf: vi.fn(async () => undefined),
  });
  return { app, workspace, openFile, revealInFolder, setViewState, explorerLeaf };
}

it('opens a file in a new tab, and reports one that is missing', async () => {
  const note = createFile('Notes/Plan.md');
  const h = setup([note]);
  await openVaultContent(h.app, note.path);
  expect(h.workspace.getLeaf).toHaveBeenCalledWith('tab');
  expect(h.openFile).toHaveBeenCalledWith(note);

  await openVaultContent(h.app, 'Missing/Plan.md');
  expect(h.openFile).toHaveBeenCalledTimes(1);
  expect(noticeMessages()).toEqual(['Linked content is missing: Missing/Plan.md']);
});

it('hands a type Obsidian has no view for to the current leaf, which passes it to the system', async () => {
  const [page, note] = [createFile('Swap/Room.html'), createFile('Swap/Task.md')];
  const h = setup([page, note]);
  Object.assign(h.app, { viewRegistry: { getTypeByExtension: (extension: string) => (extension === 'md' ? 'markdown' : undefined) } });
  await openVaultContent(h.app, page.path);
  expect(h.workspace.getLeaf).toHaveBeenLastCalledWith(false);
  expect(h.openFile).toHaveBeenLastCalledWith(page);
  await openVaultContent(h.app, note.path);
  expect(h.workspace.getLeaf).toHaveBeenLastCalledWith('tab');
});

it.each([
  ['open', (file: TFile) => fileViewLeaf(file)],
  ['deferred', (file: TFile) => ({
    isDeferred: true, view: {}, getViewState: () => ({ type: 'markdown', state: { file: file.path } }),
  }) as unknown as WorkspaceLeaf],
])('reveals the %s editor tab that already shows the file', async (_case, leafFor) => {
  const file = createFile('Notes/Restored.md');
  const leaf = leafFor(file);
  const h = setup([file], [fileViewLeaf(createFile('Notes/Other.md')), leaf]);
  await openVaultContent(h.app, file.path);
  expect(h.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
  expect(h.workspace.getLeaf).not.toHaveBeenCalled();
  expect(h.openFile).not.toHaveBeenCalled();
});

it('reveals a folder in the Files view, opening that view first when there is none', async () => {
  const folder = createFolder('Projects');
  const h = setup([folder]);
  await openVaultContent(h.app, folder.path);
  expect(h.workspace.revealLeaf).toHaveBeenCalledWith(h.explorerLeaf);
  expect(h.revealInFolder).toHaveBeenCalledWith(folder);
  expect(h.setViewState).not.toHaveBeenCalled();

  h.workspace.getLeavesOfType.mockReturnValue([]);
  await openVaultContent(h.app, folder.path);
  expect(h.setViewState).toHaveBeenCalledWith({ type: 'file-explorer', active: true });
  expect(h.revealInFolder).toHaveBeenCalledTimes(2);
  expect(noticeMessages()).toEqual([]);
});

it.each([
  ['revealing the Files view', (h: ReturnType<typeof setup>, failure: Error) => { h.workspace.revealLeaf.mockRejectedValue(failure); }],
  ['revealing the folder in it', (h: ReturnType<typeof setup>, failure: Error) => { h.revealInFolder.mockRejectedValue(failure); }],
  ['opening the Files view', (h: ReturnType<typeof setup>, failure: Error) => {
    h.workspace.getLeavesOfType.mockReturnValue([]);
    h.setViewState.mockRejectedValue(failure);
  }],
])('reports one notice when %s fails', async (_case, fail) => {
  const h = setup([createFolder('Projects')]);
  fail(h, new Error('Folder reveal failed'));
  await expect(openVaultContent(h.app, 'Projects')).resolves.toBeUndefined();
  expect(noticeMessages()).toEqual(['Failed to open Linked content: Folder reveal failed']);
});
