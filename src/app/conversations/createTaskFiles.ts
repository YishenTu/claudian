import { TFolder, type Vault } from 'obsidian';

import { throwIfAborted } from '@/utils/abort';

/** Once the task folder is created, finish the note and registration together. */
export async function createTaskFiles(vault: Vault, path: string, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal, 'Session tool call was cancelled');
  if (vault.getAbstractFileByPath(path)) {
    throw new Error(`"${path}" already exists. Inspect it and use set_folder to reuse it, or choose another name.`);
  }
  let prefix = '';
  for (const part of path.split('/').slice(0, -1)) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const entry = vault.getAbstractFileByPath(prefix);
    if (!entry) {
      throwIfAborted(signal, 'Session tool call was cancelled');
      await vault.createFolder(prefix);
    } else if (!(entry instanceof TFolder)) throw new Error(`"${prefix}" is a file. Choose a folder.`);
  }
  throwIfAborted(signal, 'Session tool call was cancelled');
  const folder = await vault.createFolder(path);
  await vault.create(`${folder.path}/Task.md`, `# ${folder.name}\n`);
}
