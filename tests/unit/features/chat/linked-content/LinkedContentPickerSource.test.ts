import { TFile, TFolder } from 'obsidian';

import { LinkedContentPickerSource } from '@/features/chat/linked-content/LinkedContentPickerSource';
import { setLocale, t } from '@/i18n/i18n';

function createFile(path: string): TFile {
  const file = new TFile();
  Object.assign(file, {
    path,
    name: path.split('/').pop() ?? '',
    basename: (path.split('/').pop() ?? '').replace(/\.[^.]+$/, ''),
    extension: path.split('.').pop() ?? '',
  });
  return file;
}

function createFolder(path: string): TFolder {
  const folder = new TFolder();
  Object.assign(folder, { path, name: path.split('/').pop() ?? '' });
  return folder;
}

describe('LinkedContentPickerSource', () => {
  it('synchronously combines None, visible folders, Markdown Notes, and other files', () => {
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
      expect.objectContaining({ kind: 'none', label: 'None', path: null }),
      expect.objectContaining({ kind: 'folder', label: 'Projects', detail: 'Projects' }),
      expect.objectContaining({ kind: 'file', label: 'Plan.pdf', detail: 'Assets/Plan.pdf' }),
      expect.objectContaining({ kind: 'file', label: 'Plan', detail: 'Notes/Plan.md' }),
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
      expect(paths()).toEqual([null, 'Alpha', 'Zeta', 'Notes/A.md', 'Notes/B.md']);
      expect(compare).toHaveBeenCalled();
      compare.mockClear();
      expect(paths()).toEqual([null, 'Alpha', 'Zeta', 'Notes/A.md', 'Notes/B.md']);
      expect(compare).not.toHaveBeenCalled();

      currentFiles = [...files, createFile('Notes/0.md')];
      expect(paths()).toEqual([null, 'Alpha', 'Zeta', 'Notes/0.md', 'Notes/A.md', 'Notes/B.md']);
      currentFolders = [...folders, createFolder('Beta')];
      expect(paths()).toEqual([null, 'Alpha', 'Beta', 'Zeta', 'Notes/0.md', 'Notes/A.md', 'Notes/B.md']);

      // The None choice follows the current locale even when the vault choices are reused.
      setLocale('de');
      expect(source.list()[0]).toMatchObject({ kind: 'none', label: t('common.none') });
      expect(t('common.none')).not.toBe('None');
    } finally {
      compare.mockRestore();
      setLocale('en');
    }
  });
});
