import { WIDGET_GUIDE_FILES, WIDGET_GUIDE_FOLDER } from '@/core/prompt/widgetGuide';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';

/** Keeps the Vault copy of the widget guide equal to the one this plugin version ships. */
export class WidgetGuideStore {
  constructor(private readonly adapter: Pick<VaultFileAdapter, 'ensureManagedFolder' | 'writeManagedFile'>) {}

  /** Writes each guide file; unchanged files are left untouched, so synced Vaults see no churn. */
  async ensure(): Promise<void> {
    await this.adapter.ensureManagedFolder(WIDGET_GUIDE_FOLDER);
    for (const [name, content] of Object.entries(WIDGET_GUIDE_FILES)) {
      await this.adapter.writeManagedFile(`${WIDGET_GUIDE_FOLDER}/${name}`, content);
    }
  }
}
