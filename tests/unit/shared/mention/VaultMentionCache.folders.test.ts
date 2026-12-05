import { App, TFile, TFolder } from 'obsidian';

import { VaultFolderCache } from '@/shared/mention/VaultMentionCache';

function createFolder(path: string): TFolder {
  return Object.assign(new TFolder(), { path, name: path.split('/').pop() ?? '' });
}

function createFile(path: string): TFile {
  return Object.assign(new TFile(), { path, name: path.split('/').pop() ?? '', extension: path.split('.').pop() ?? '' });
}

describe('VaultFolderCache', () => {
  it('excludes root and hidden folders', () => {
    const loadedFiles = [
      createFolder(''),
      createFolder('/'),
      createFolder('//'),
      createFolder('.obsidian'),
      createFolder('src/.private'),
      createFolder('src'),
      createFolder('src/components'),
      createFile('notes/example.md'),
    ];
    const app = new App();
    Object.assign(app.vault, {
        getAllLoadedFiles: vi.fn(() => loadedFiles),
    });
    const cache = new VaultFolderCache(app);

    const folders = cache.getFolders().map(folder => folder.path);

    expect(folders).toEqual(['src', 'src/components']);
  });

  it('returns cached folders until marked dirty', () => {
    let loadedFiles = [createFolder('src')];
    const getAllLoadedFiles = vi.fn(() => loadedFiles);
    const app = new App();
    app.vault.getAllLoadedFiles = getAllLoadedFiles;
    const cache = new VaultFolderCache(app);

    const initial = cache.getFolders().map(folder => folder.path);
    loadedFiles = [createFolder('docs')];
    const second = cache.getFolders().map(folder => folder.path);

    expect(initial).toEqual(['src']);
    expect(second).toEqual(['src']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);

    cache.markDirty();
    const refreshed = cache.getFolders().map(folder => folder.path);

    expect(refreshed).toEqual(['docs']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });

  it('retries a failed first load on the next read, then caches the result', () => {
    const getAllLoadedFiles = vi.fn((): TFolder[] => {
      throw new Error('Vault error');
    });
    const app = new App();
    app.vault.getAllLoadedFiles = getAllLoadedFiles;
    const cache = new VaultFolderCache(app);
    expect(cache.getFolders()).toEqual([]);

    getAllLoadedFiles.mockImplementation(() => [createFolder('src')]);
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['src']);
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['src']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });

  it('returns stale folders while a reload fails and retries it on the next read', () => {
    const getAllLoadedFiles = vi.fn()
      .mockReturnValueOnce([createFolder('src')])
      .mockImplementationOnce(() => {
        throw new Error('Vault error');
      })
      .mockReturnValue([createFolder('lib')]);
    const app = new App();
    app.vault.getAllLoadedFiles = getAllLoadedFiles;
    const cache = new VaultFolderCache(app);

    expect(cache.getFolders().map(folder => folder.path)).toEqual(['src']);

    cache.markDirty();
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['src']);
    // A folder renamed during the failure appears without another vault event.
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['lib']);
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['lib']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(3);
  });

  it('does not reload repeatedly when vault has no visible folders', () => {
    const getAllLoadedFiles = vi.fn(() => []);
    const app = new App();
    app.vault.getAllLoadedFiles = getAllLoadedFiles;
    const cache = new VaultFolderCache(app);

    expect(cache.getFolders()).toEqual([]);
    expect(cache.getFolders()).toEqual([]);

    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
  });
});
