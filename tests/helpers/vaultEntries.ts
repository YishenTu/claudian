import { TFile, TFolder } from 'obsidian';

export function createFolder(path: string): TFolder {
  return Object.assign(new TFolder(), { path, name: path.split('/').pop() ?? '' });
}

export function createFile(path: string): TFile {
  const name = path.split('/').pop() ?? '';
  return Object.assign(new TFile(), {
    path,
    name,
    basename: name.replace(/\.[^.]+$/, ''),
    extension: path.split('.').pop() ?? '',
  });
}
