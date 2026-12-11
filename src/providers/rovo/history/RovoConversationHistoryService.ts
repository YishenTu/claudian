import { copyProviderHistoryState } from '@/core/providers/providerHistory';

import type {
  ProviderConversationHistoryService,
  ProviderHistoryInput,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '../../../core/providers/types';

/**
 * Rovo ACP resumes sessions live via `session/load` while Claudian stores the
 * conversation transcript itself.
 */
export class RovoConversationHistoryService implements ProviderConversationHistoryService {
  async hydrateConversationHistory(input: ProviderHistoryInput): Promise<ProviderHistoryUpdate> {
    return copyProviderHistoryState(input);
  }

  async readNativeHistoryRevision(): Promise<string | null> {
    return null;
  }

  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    return conversation?.sessionId ?? null;
  }

  async buildForkProviderState(): Promise<Record<string, unknown>> {
    throw new Error('Rovo does not support forking conversations.');
  }

  buildPersistedProviderState(): Record<string, unknown> | undefined {
    return undefined;
  }
}
