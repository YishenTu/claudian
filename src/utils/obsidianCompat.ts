import type { EditorView } from '@codemirror/view';
import type { App, Editor, Menu, MenuItem, TAbstractFile, TFile, Vault } from 'obsidian';

/**
 * Gets the CodeMirror EditorView from an Obsidian Editor.
 * Obsidian's Editor type doesn't expose the internal `.cm` property.
 */
export function getEditorView(editor: Editor): EditorView | undefined {
  return (editor as unknown as { cm?: EditorView }).cm;
}

/** Space between a menu and its submenu, in pixels. */
const SUBMENU_GAP = 2;

/**
 * Gives an item of an in-app menu a submenu and returns it. Obsidian's types leave out `setSubmenu` and `dom`. A
 * submenu does not inherit its parent's choice, so with native menus enabled it would open as a system menu over the
 * parent. Obsidian also opens it a few pixels inside the parent, or over it in a narrow window, so it is moved clear.
 */
export function createSubmenu(item: MenuItem): Menu {
  const { dom: itemEl } = item as unknown as { dom: HTMLElement };
  const submenu = (item as unknown as { setSubmenu(): Menu & { dom: HTMLElement } }).setSubmenu();
  submenu.setUseNativeMenu(false);
  const showAtPosition = submenu.showAtPosition.bind(submenu);
  submenu.showAtPosition = (position, doc) => {
    showAtPosition(position, doc);
    const parentEl = itemEl.closest('.menu');
    // Phones show menus as sheets, which Obsidian leaves without a position.
    if (parentEl && submenu.dom.style.left) placeSubmenu(submenu.dom, parentEl.getBoundingClientRect());
    return submenu;
  };
  return submenu;
}

/** Moves a shown submenu beside its parent, or below or above it when neither side has room, within the window. */
function placeSubmenu(submenuEl: HTMLElement, parent: DOMRect): void {
  const { clientWidth, clientHeight } = submenuEl.ownerDocument.body;
  const { offsetWidth: width, offsetHeight: height } = submenuEl;
  const maxLeft = clientWidth - width;
  const maxTop = clientHeight - height;
  let top = submenuEl.getBoundingClientRect().top;
  let left = [parent.right + SUBMENU_GAP, parent.left - SUBMENU_GAP - width].find(x => x >= 0 && x <= maxLeft);
  if (left === undefined) {
    left = parent.left;
    top = [parent.bottom + SUBMENU_GAP, parent.top - SUBMENU_GAP - height].find(y => y >= 0 && y <= maxTop) ?? top;
  }
  submenuEl.style.left = `${Math.max(0, Math.min(left, maxLeft))}px`;
  submenuEl.style.top = `${Math.max(0, Math.min(top, maxTop))}px`;
}

// The case-insensitive lookup is available in Obsidian but absent from its public types.
type VaultLookup = Vault & { getAbstractFileByPathInsensitive?(path: string): TAbstractFile | null };

export function findVaultEntry(vault: VaultLookup, path: string): TAbstractFile | null {
  if (/^file:/i.test(path)) return null;
  return vault.getAbstractFileByPath(path) ?? vault.getAbstractFileByPathInsensitive?.(path) ?? null;
}

/** Preserve existing folders' spelling, allow a new suffix and reject a file anywhere in the path. */
export function resolveVaultFolderPath(vault: Vault, path: string): string | null {
  let prefix = '';
  for (const segment of path.split('/')) {
    const candidate = prefix ? `${prefix}/${segment}` : segment;
    const entry = findVaultEntry(vault, candidate);
    if (isVaultFile(entry)) return null;
    prefix = entry?.path ?? candidate;
  }
  return prefix;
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
