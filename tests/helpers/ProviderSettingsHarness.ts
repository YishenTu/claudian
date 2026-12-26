import { within } from '@testing-library/dom';

import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderSettingsTabRenderer, ProviderSettingsTabRendererContext, SettingsTextEdits } from '@/core/providers/types';
import { CommittedControls } from '@/shared/settings/CommittedControls';
import { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';

export function createSettingsTextEdits(): SettingsTextEdits {
  return new DebouncedSettingsWriter(
    () => { throw new Error('Provider panels commit through their own settings operations'); },
    error => { throw error; },
  );
}

/** Mount the real environment, model and execution-target sections over the shared Obsidian host. */
export function mountProviderSettings(
  renderer: ProviderSettingsTabRenderer,
  host: ProviderHost,
  context: Partial<Omit<ProviderSettingsTabRendererContext, 'plugin'>> = {},
) {
  const container = document.body.createDiv();
  const textEdits = context.textEdits ?? createSettingsTextEdits();
  const handle = renderer.render(container, {
    plugin: host,
    textEdits,
    controls: new CommittedControls(),
    notifyProviderModelOptionsChanged() {},
    ...context,
  });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    handle?.dispose();
    container.remove();
  };
  onTestFinished(dispose);
  return { container, textEdits, ui: within(container), refresh: () => handle?.refresh(), dispose };
}
