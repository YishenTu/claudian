import type { ProviderSessionReference } from '@/core/execution/ProviderExecutionRequest';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { findComposerSessionMentions } from '@/features/chat/composer/composerSessionMentions';
import { t } from '@/i18n/i18n';

/** Mentions become id references; the agent reads the session itself with the read-session tool. */
export async function resolveSessionMentions(
  host: ChatFeatureHost,
  text: string,
  signal: AbortSignal,
): Promise<{ text: string; references: ProviderSessionReference[] }> {
  const mentions = findComposerSessionMentions(text);
  const references = new Map<string, ProviderSessionReference>();
  for (const mention of mentions) {
    if (references.has(mention.conversationId)) continue;
    try {
      signal.throwIfAborted();
      // Ids can precede the deferred metadata scan. History stays unread: the agent's read tool reports it.
      await host.ensureConversationMetadataLoaded([mention.conversationId]);
      signal.throwIfAborted();
      const conversation = host.getConversationMetadata(mention.conversationId);
      if (!conversation) throw new Error(t('chat.sessionTools.sessionMissing'));
      references.set(conversation.id, {
        id: conversation.id, title: conversation.title, providerId: conversation.providerId,
        updatedAt: new Date(conversation.lastActivityAt).toISOString(),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(t('chat.sessionTools.mentionFailed', { title: mention.title, reason }), { cause: error });
    }
  }
  let rewritten = text;
  for (const mention of [...mentions].reverse()) {
    const title = references.get(mention.conversationId)!.title;
    rewritten = rewritten.slice(0, mention.index) + `@"${title}"` + rewritten.slice(mention.index + mention.fullMatch.length);
  }
  return { text: rewritten, references: [...references.values()] };
}
