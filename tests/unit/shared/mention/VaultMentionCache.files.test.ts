import { App, type TFile } from 'obsidian';

import { VaultFileCache } from '@/shared/mention/VaultMentionCache';

describe('VaultFileCache', () => {
  let mockApp: App;
  let mockFiles: TFile[];

  beforeEach(() => {
    mockFiles = [
      { path: 'note1.md', name: 'note1.md' } as TFile,
      { path: 'note2.md', name: 'note2.md' } as TFile,
    ];

    mockApp = new App();
    Object.assign(mockApp.vault, {
        getFiles: vi.fn().mockReturnValue(mockFiles),
    });
  });

  describe('getFiles', () => {
    it('returns stale files while a reload fails and retries it on the next read', () => {
      const created = { path: 'created.md', name: 'created.md' } as TFile;
      const getFiles = vi.fn()
        .mockReturnValueOnce(mockFiles)
        .mockImplementationOnce(() => {
          throw new Error('Vault error');
        })
        .mockReturnValue([...mockFiles, created]);
      mockApp.vault.getFiles = getFiles;
      const cache = new VaultFileCache(mockApp);

      const loaded = cache.getFiles();
      expect(loaded).toEqual(mockFiles);

      cache.markDirty();
      // The last successful list, as the same instance, so nothing derived from it is rebuilt.
      expect(cache.getFiles()).toBe(loaded);
      // No further vault event is needed: the failed reload is retried.
      expect(cache.getFiles()).toEqual([...mockFiles, created]);
      expect(cache.getFiles()).toEqual([...mockFiles, created]);
      expect(getFiles).toHaveBeenCalledTimes(3);
    });

    it('should invoke onLoadError callback when getFiles fails', () => {
      const error = new Error('Vault error');
      mockApp.vault.getFiles = vi.fn(() => {
        throw error;
      });
      const onLoadError = vi.fn();

      const cache = new VaultFileCache(mockApp, { onLoadError });
      cache.getFiles();

      expect(onLoadError).toHaveBeenCalledWith(error);
    });

    it('should not reload repeatedly when vault has no files', () => {
      mockApp.vault.getFiles = vi.fn().mockReturnValue([]);
      const cache = new VaultFileCache(mockApp);

      expect(cache.getFiles()).toEqual([]);
      expect(cache.getFiles()).toEqual([]);

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });

    it('retries a failed first load on the next read, then caches the result', () => {
      mockApp.vault.getFiles = vi.fn(() => {
        throw new Error('Vault error');
      });
      const cache = new VaultFileCache(mockApp);
      expect(cache.getFiles()).toEqual([]);

      vi.mocked(mockApp.vault.getFiles).mockReturnValue(mockFiles);
      expect(cache.getFiles()).toBe(mockFiles);
      expect(cache.getFiles()).toBe(mockFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(2);
    });
  });

  describe('markDirty', () => {
    it('should force re-fetch on next getFiles call', () => {
      const cache = new VaultFileCache(mockApp);
      const initial = cache.getFiles();
      expect(initial).toEqual(mockFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);

      expect(cache.getFiles()).toBe(initial);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);

      const newFiles = [{ path: 'note3.md', name: 'note3.md' } as TFile];
      vi.mocked(mockApp.vault.getFiles).mockReturnValue(newFiles);

      cache.markDirty();
      const files = cache.getFiles();

      expect(files).toEqual(newFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(2);
    });
  });
});
