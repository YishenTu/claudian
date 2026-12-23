import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

/** The conversation's model as its provider's selector names it; empty when none is stored. */
export function getConversationModelLabel(
  conversation: Pick<ConversationMeta, 'providerId' | 'selectedModel'>,
  settings: ChatFeatureHost['settings'],
): string {
  const selectedModel = typeof conversation.selectedModel === 'string'
    ? conversation.selectedModel.trim()
    : '';
  if (!selectedModel) return '';

  try {
    return ProviderRegistry
      .getChatUIConfig(conversation.providerId)
      .getModelOptions(settings)
      .find(option => option.value === selectedModel)
      ?.label ?? selectedModel;
  } catch {
    return selectedModel;
  }
}
