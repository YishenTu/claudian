
import { createFile, createFolder } from '@test/helpers/vaultEntries';

import { LinkedContentPickerSource } from '@/features/chat/linked-content/LinkedContentPickerSource';

describe('LinkedContentPickerSource', () => {
  it('synchronously combines visible folders, Markdown Notes, and other files', () => {
    const source = new LinkedContentPickerSource({
      getCachedVaultFiles: () => [
        createFile('Notes/Plan.md'),
        createFile('Assets/Plan.pdf'),
        createFile('.obsidian/workspace.json'),
      ],
      getCachedVaultFolders: () => [
        createFolder('Projects'),
        createFolder('Projects'),
        createFolder('.hidden'),
      ],
    });

    expect(source.list()).toEqual([
      expect.objectContaining({ path: 'Projects', icon: 'folder' }),
      expect.objectContaining({ path: 'Assets/Plan.pdf', icon: 'book-open' }),
      expect.objectContaining({ path: 'Notes/Plan.md', icon: 'file-text' }),
    ]);
  });

  it('normalizes cached paths with the core codec and ignores invalid entries', () => {
    const source = new LinkedContentPickerSource({
      getCachedVaultFiles: () => [createFile('Notes\\Draft.md'), createFile('../outside.md')],
      getCachedVaultFolders: () => [],
    });

    const items = source.list();

    expect(items).toContainEqual(expect.objectContaining({ path: 'Notes/Draft.md' }));
    expect(items).not.toContainEqual(expect.objectContaining({ path: '../outside.md' }));
  });

  it('reuses sorted choices while the vault index arrays are unchanged and rederives when either changes', () => {
    const files = [createFile('Notes/B.md'), createFile('Notes/A.md')];
    const folders = [createFolder('Zeta'), createFolder('Alpha')];
    let currentFiles = files;
    let currentFolders = folders;
    const source = new LinkedContentPickerSource({
      getCachedVaultFiles: () => currentFiles,
      getCachedVaultFolders: () => currentFolders,
    });
    const paths = () => source.list().map(item => item.path);
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      expect(paths()).toEqual(['Alpha', 'Zeta', 'Notes/A.md', 'Notes/B.md']);
      expect(compare).toHaveBeenCalled();
      compare.mockClear();
      expect(paths()).toEqual(['Alpha', 'Zeta', 'Notes/A.md', 'Notes/B.md']);
      expect(compare).not.toHaveBeenCalled();

      currentFiles = [...files, createFile('Notes/0.md')];
      expect(paths()).toEqual(['Alpha', 'Zeta', 'Notes/0.md', 'Notes/A.md', 'Notes/B.md']);
      currentFolders = [...folders, createFolder('Beta')];
      expect(paths()).toEqual(['Alpha', 'Beta', 'Zeta', 'Notes/0.md', 'Notes/A.md', 'Notes/B.md']);
    } finally {
      compare.mockRestore();
    }
  });
});
