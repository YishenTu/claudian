import type { EditorView } from '@codemirror/view';
import type { App, Editor, Menu, MenuItem, TFile } from 'obsidian';

/**
 * Gets the CodeMirror EditorView from an Obsidian Editor.
 * Obsidian's Editor type doesn't expose the internal `.cm` property.
 */
export function getEditorView(editor: Editor): EditorView | undefined {
  return (editor as unknown as { cm?: EditorView }).cm;
}

/** Gives a menu item a submenu and returns it. Obsidian's types leave out `setSubmenu`. */
export function createSubmenu(item: MenuItem): Menu {
  return (item as unknown as { setSubmenu(): Menu }).setSubmenu();
}

export function getVaultFileByPath(app: App, filePath: string): TFile | null {
  // Obsidian falls back to its external-file manager when a vault lookup starts with `file:`.
  if (/^file:/i.test(filePath)) {
    return null;
  }
  const file = app.vault.getAbstractFileByPath(filePath);
  if (isVaultFile(file)) {
    return file;
  }
  return null;
}

function isVaultFile(value: unknown): value is TFile {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Partial<TFile>;
  return typeof candidate.path === 'string'
    && typeof candidate.basename === 'string';
}
