import type { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, Conversation } from '@/core/types';
import { SettingsPostCommitError } from '@/core/types/settings';
import { tryPublish } from '@/utils/error';
import { SerialQueue } from '@/utils/SerialQueue';

import type { SettingsCoordinator } from './SettingsCoordinator';

export interface ProviderChatOptionsReconcilerDeps {
  readonly settings: Pick<SettingsCoordinator<ClaudianSettings>, 'mutateConditionally'>;
  readonly providerSettings: Pick<typeof ProviderSettingsCoordinator, 'reconcileTitleGenerationModelSelection'>;
  reconcileConversationModels(providerId: ProviderId): Promise<Conversation[]>;
  /** Title-model settings were reconciled; settings surfaces refresh their model options. */
  onSettingsReconciled(): void;
  onConversationsChanged(): void;
  /** Settings and conversations agree with the provider's options; chat refreshes its selectors. */
  onReconciled(providerId: ProviderId): void;
}

/**
 * Reconciles title-model settings and conversation model selections after a
 * provider's chat options change. Changes are serialized so a later provider
 * catalog never publishes before an earlier one has been reconciled.
 */
export class ProviderChatOptionsReconciler {
  private readonly queue = new SerialQueue();

  constructor(private readonly deps: ProviderChatOptionsReconcilerDeps) {}

  notifyChanged(providerId: ProviderId): Promise<void> {
    return this.queue.run(() => this.#reconcile(providerId));
  }

  async #reconcile(providerId: ProviderId): Promise<void> {
    const { deps } = this;
    const errors: unknown[] = [];
    try {
      await deps.settings.mutateConditionally(
        settings => deps.providerSettings.reconcileTitleGenerationModelSelection(settings),
      );
    } catch (error) {
      if (!(error instanceof SettingsPostCommitError)) throw error;
      errors.push(error.cause);
    }
    tryPublish(errors, () => deps.onSettingsReconciled());
    const changedConversations = await deps.reconcileConversationModels(providerId);
    if (changedConversations.length > 0) tryPublish(errors, () => deps.onConversationsChanged());
    tryPublish(errors, () => deps.onReconciled(providerId));
    if (errors.length) throw new AggregateError(errors, 'Model refresh failed.');
  }
}
