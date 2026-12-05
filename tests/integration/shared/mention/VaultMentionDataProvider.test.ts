import { App, TFile, TFolder } from 'obsidian';

import { LinkedContentPickerSource } from '@/features/chat/linked-content/LinkedContentPickerSource';
import { resolveContextFiles } from '@/features/inline-edit/ui/contextMentionResolver';
import { MentionSource } from '@/shared/composer-dropdown/MentionSource';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

function createFile(path: string): TFile {
  const file = Object.assign(new TFile(), { path, name: path.split('/').pop() ?? '', extension: path.split('.').pop() ?? '' });
  (file).stat = { mtime: Date.now(), ctime: Date.now(), size: 0 };
  return file;
}

function createFolder(path: string): TFolder {
  return Object.assign(new TFolder(), { path, name: path.split('/').pop() ?? '' });
}

describe('VaultMentionDataProvider', () => {
  it('returns the same cached vault files and folders without reloading until dirty', () => {
    const files = [createFile('notes/a.md')];
    const folders = [createFolder('notes')];
    const app = new App();
    Object.assign(app.vault, {
        // Obsidian builds a new array on every call.
        getFiles: vi.fn(() => [...files]),
        getAllLoadedFiles: vi.fn(() => [...folders]),
    });
    const provider = new VaultMentionDataProvider(app);

    const cachedFiles = provider.getCachedVaultFiles();
    const cachedFolders = provider.getCachedVaultFolders();
    expect(cachedFiles).toEqual(files);
    expect(cachedFolders).toEqual([{ name: 'notes', path: 'notes' }]);
    // Consumers key derived indexes on the list instances.
    expect(provider.getCachedVaultFiles()).toBe(cachedFiles);
    expect(provider.getCachedVaultFolders()).toBe(cachedFolders);

    expect(app.vault.getFiles).toHaveBeenCalledTimes(1);
    expect(app.vault.getAllLoadedFiles).toHaveBeenCalledTimes(1);

    provider.markFilesDirty();
    provider.markFoldersDirty();
    expect(provider.getCachedVaultFiles()).not.toBe(cachedFiles);
    expect(provider.getCachedVaultFolders()).not.toBe(cachedFolders);

    expect(app.vault.getFiles).toHaveBeenCalledTimes(2);
    expect(app.vault.getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });

  it('reports file load errors only once while continuing to return an empty result', () => {
    const onFileLoadError = vi.fn();
    const app = new App();
    Object.assign(app.vault, {
        getFiles: vi.fn(() => {
          throw new Error('Vault unavailable');
        }),
        getAllLoadedFiles: vi.fn(() => []),
    });
    const provider = new VaultMentionDataProvider(app, { onFileLoadError });

    expect(provider.getCachedVaultFiles()).toEqual([]);
    expect(provider.getCachedVaultFiles()).toEqual([]);

    expect(app.vault.getFiles).toHaveBeenCalledTimes(2);
    expect(onFileLoadError).toHaveBeenCalledTimes(1);
  });
});

/** The view owns one subscription shared by every tab's mention source. */
describe('VaultMentionDataProvider vault events', () => {
  function fixture() {
    const app = new App();
    const file = createFile('notes/a.md');
    Object.assign(app.vault, {
      getFiles: vi.fn(() => [file]),
      getAllLoadedFiles: vi.fn(() => [createFolder('notes'), file]),
    });
    const on = vi.spyOn(app.vault, 'on');
    const provider = new VaultMentionDataProvider(app);
    const unsubscribe = provider.register(app.vault);
    const files = provider.getCachedVaultFiles();
    const folders = provider.getCachedVaultFolders();
    return { provider, vault: app.vault, on, file, files, folders, unsubscribe };
  }

  it.each(['create', 'delete', 'rename'])('reloads both caches as new lists after %s', event => {
    const { provider, vault, file, files, folders } = fixture();
    vault.trigger(event, file, 'notes/old.md');
    expect(provider.getCachedVaultFiles()).not.toBe(files);
    expect(provider.getCachedVaultFolders()).not.toBe(folders);
    expect(vault.getFiles).toHaveBeenCalledTimes(2);
    expect(vault.getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });

  it('keeps both lists when only file content changed', () => {
    const { provider, vault, file, files, folders } = fixture();
    // Obsidian replaces `stat` on the same TFile before it emits `modify`.
    file.stat = { ...file.stat, mtime: file.stat.mtime + 1 };
    vault.trigger('modify', file);
    expect(provider.getCachedVaultFiles()).toBe(files);
    expect(provider.getCachedVaultFolders()).toBe(folders);
    expect(vault.getFiles).toHaveBeenCalledTimes(1);
    expect(vault.getAllLoadedFiles).toHaveBeenCalledTimes(1);
  });

  it('lets the linked-content picker sort the vault once until its structure changes', () => {
    const { provider, vault } = fixture();
    // Two of each, so a re-sort is observable through localeCompare.
    const files = ['notes/b.md', 'notes/a.md'].map(path => Object.assign(createFile(path), { basename: path.slice(6, 7) }));
    vi.mocked(vault.getFiles).mockReturnValue(files);
    vi.mocked(vault.getAllLoadedFiles).mockReturnValue([createFolder('zeta'), createFolder('notes'), ...files]);
    vault.trigger('create', files[0]);
    const picker = new LinkedContentPickerSource({
      getCachedVaultFiles: () => provider.getCachedVaultFiles(),
      getCachedVaultFolders: () => provider.getCachedVaultFolders(),
    });
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    onTestFinished(() => compare.mockRestore());
    const paths = () => picker.list().map(item => item.path);

    expect(paths()).toEqual([null, 'notes', 'zeta', 'notes/a.md', 'notes/b.md']);
    compare.mockClear();
    vault.trigger('modify', files[0]);
    expect(paths()).toEqual([null, 'notes', 'zeta', 'notes/a.md', 'notes/b.md']);
    expect(compare).not.toHaveBeenCalled();

    const created = Object.assign(createFile('notes/0.md'), { basename: '0' });
    vi.mocked(vault.getFiles).mockReturnValue([...files, created]);
    vault.trigger('create', created);
    expect(paths()).toEqual([null, 'notes', 'zeta', 'notes/0.md', 'notes/a.md', 'notes/b.md']);
  });

  it('serves the last loaded lists while reloads fail and recovers on the first read that succeeds', () => {
    const { provider, vault, file, files } = fixture();
    const getFiles = () => provider.getCachedVaultFiles();
    expect(resolveContextFiles('@notes/a.md', getFiles)).toEqual(['notes/a.md']);
    // Obsidian renames the TFile in place; then two reloads fail.
    Object.assign(file, { path: 'notes/b.md', name: 'b.md' });
    const fail = () => { throw new Error('Vault unavailable'); };
    vi.mocked(vault.getFiles).mockImplementationOnce(fail).mockImplementationOnce(fail);
    vault.trigger('rename', file, 'notes/a.md');
    // While failing, every read retries but serves the same list, so nothing derived from it is rebuilt.
    expect(provider.getCachedVaultFiles()).toBe(files);
    expect(provider.getCachedVaultFiles()).toBe(files);
    expect(vault.getFiles).toHaveBeenCalledTimes(3);
    // The first successful read publishes the current files without another vault event.
    expect(resolveContextFiles('@notes/b.md', getFiles)).toEqual(['notes/b.md']);
    expect(resolveContextFiles('@notes/a.md', getFiles)).toEqual([]);
  });

  it('offers a file created during a failed reload as the mention query that missed it is extended', () => {
    const { provider, vault } = fixture();
    const mentions = new MentionSource({
      getCachedVaultFiles: () => provider.getCachedVaultFiles(),
      getCachedVaultFolders: () => provider.getCachedVaultFolders(),
    });
    onTestFinished(() => mentions.destroy());
    const created = createFile('New Project.md');
    vi.mocked(vault.getFiles)
      .mockImplementationOnce(() => { throw new Error('Vault unavailable'); })
      .mockReturnValue([createFile('notes/a.md'), created]);
    vault.trigger('create', created);

    // The failed reload serves the old files, where the spaced query matches nothing.
    expect(mentions.match('@New P', 6)).toBeNull();
    // The next keystroke reads the recovered files instead of trusting the earlier miss.
    const match = mentions.match('@New Pr', 7);
    expect(match?.query).toBe('New Pr');
    expect(mentions.load(match!, new AbortController().signal).map(item => item.id)).toEqual(['vault-file:New Project.md']);
  });

  it('releases each listener once and refreshes stale caches after reopening', () => {
    const { provider, vault, on, unsubscribe } = fixture();
    const offref = vi.spyOn(vault, 'offref');
    unsubscribe();
    unsubscribe();
    expect(offref.mock.calls).toEqual(on.mock.results.map(result => [result.value]));
    // A released listener no longer marks the caches stale.
    vault.trigger('create');
    provider.getCachedVaultFiles();
    expect(vault.getFiles).toHaveBeenCalledTimes(1);
    provider.register(vault);
    provider.getCachedVaultFiles();
    provider.getCachedVaultFolders();
    expect(vault.getFiles).toHaveBeenCalledTimes(2);
    expect(vault.getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });
});
