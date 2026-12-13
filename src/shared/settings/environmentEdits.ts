import { Notice } from 'obsidian';

import type { EnvironmentScopeUpdate } from '@/core/providers/providerEnvironment';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { SettingsTextEdits } from '@/core/providers/types';
import { type EnvironmentScope, SettingsPostCommitError } from '@/core/types/settings';
import { t } from '@/i18n/i18n';

export function environmentText(plugin: ProviderHost, edits: SettingsTextEdits, scope: EnvironmentScope): string {
  return edits.getText(scope)?.value ?? plugin.getEnvironmentVariablesForScope(scope);
}

/** A legacy snippet may replace several scopes. Commit them and report the result once. */
export async function applyEnvironmentEdits(
  plugin: ProviderHost,
  edits: SettingsTextEdits,
  updates: readonly EnvironmentScopeUpdate[],
  failure: 'settings.environmentSaveFailed' | 'settings.envSnippets.insertFailed',
): Promise<boolean> {
  let changed: EnvironmentScope[] = [];
  try {
    await edits.saveText(updates.map(update => update.scope), async () => {
      changed = updates.length === 1
        ? await plugin.applyEnvironmentVariables(updates[0].scope, updates[0].envText)
        : await plugin.applyEnvironmentVariablesBatch(updates);
    });
  } catch (error) {
    const committed = error instanceof SettingsPostCommitError;
    new Notice(t(committed ? 'settings.environmentRefreshFailed' : failure));
    return committed;
  }
  if (changed.length) new Notice(t('settings.environmentApplied'));
  return changed.length > 0;
}
