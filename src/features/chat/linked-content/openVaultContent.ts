import type { App, WorkspaceLeaf } from 'obsidian';
import { FileView, Notice, TFile, TFolder } from 'obsidian';

import { t } from '@/i18n/i18n';

/** Opens a file or reveals a folder shown with a chat, reporting missing content and failures as notices. */
export async function openVaultContent(app: App, path: string): Promise<void> {
  const target = app.vault.getAbstractFileByPath(path);
  try {
    if (target instanceof TFile) await revealFile(app, target);
    else if (target instanceof TFolder) await revealFolder(app, target);
    else new Notice(t('chat.linkedContent.missingNotice', { path }));
  } catch (error) {
    new Notice(
      t('chat.linkedContent.openFailed', { path, error: error instanceof Error ? error.message : String(error) }),
    );
  }
}

async function revealFile(app: App, file: TFile): Promise<void> {
  const { workspace } = app;
  let existingLeaf: WorkspaceLeaf | null = null;
  workspace.iterateRootLeaves(leaf => {
    if (
      existingLeaf === null
      && (
        leaf.view instanceof FileView
          ? leaf.view.file?.path === file.path
          : leaf.isDeferred && leaf.getViewState().state?.file === file.path
      )
    ) {
      existingLeaf = leaf;
    }
  });
  if (existingLeaf) {
    await workspace.revealLeaf(existingLeaf);
    return;
  }
  // Obsidian hands a type without a view, such as HTML, to the system and would leave a new tab empty.
  const { viewRegistry } = app as App & { viewRegistry?: { getTypeByExtension?(extension: string): string | undefined } };
  const opensOutside = !!viewRegistry?.getTypeByExtension && !viewRegistry.getTypeByExtension(file.extension);
  await workspace.getLeaf(opensOutside ? false : 'tab').openFile(file);
}

async function revealFolder({ workspace }: App, folder: TFolder): Promise<void> {
  type FileExplorerView = {
    revealInFolder?: (target: TFolder) => Promise<void> | void;
    revealFile?: (target: TFolder) => Promise<void> | void;
  };
  type FileExplorerLeaf = {
    view?: FileExplorerView;
    setViewState?: (state: { type: string; active: boolean }) => Promise<void>;
  };
  let leaf = workspace.getLeavesOfType('file-explorer')[0] as FileExplorerLeaf | undefined;
  if (!leaf) {
    leaf = (workspace.getLeftLeaf(false) ?? workspace.getLeaf('tab')) as unknown as FileExplorerLeaf;
    await leaf.setViewState?.({ type: 'file-explorer', active: true });
  }
  await workspace.revealLeaf(leaf as never);
  const reveal = leaf.view?.revealInFolder ?? leaf.view?.revealFile;
  await reveal?.call(leaf.view, folder);
}
