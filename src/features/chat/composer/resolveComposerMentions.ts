import type { ProviderProfileReference, ProviderSessionReference } from '@/core/execution/ProviderExecutionRequest';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import { findComposerMentions } from '@/features/chat/composer/composerMentions';
import { t } from '@/i18n/i18n';

/** Resolve stable draft ids at submission. Only sessions expose their ids to the agent. */
export async function resolveComposerMentions(
  host: ChatSessionHost,
  text: string,
  signal: AbortSignal,
) {
  const mentions = findComposerMentions(text);
  const profiles = new Map<string, ProviderProfileReference>();
  const references = new Map<string, ProviderSessionReference>();
  for (const mention of mentions) {
    if (mention.target === 'profile') {
      if (profiles.has(mention.id)) continue;
      const profile = host.profiles.get(mention.id);
      if (!profile) throw new Error(t('chat.sessionTools.profileMissing', { name: mention.title }));
      profiles.set(mention.id, { name: profile.name, description: profile.description });
      continue;
    }
    if (references.has(mention.id)) continue;
    try {
      signal.throwIfAborted();
      // Ids can precede the deferred metadata scan. History stays unread: the agent's read tool reports it.
      await host.ensureConversationMetadataLoaded([mention.id]);
      signal.throwIfAborted();
      const conversation = host.getConversationMetadata(mention.id);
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
    const title = mention.target === 'profile' ? profiles.get(mention.id)!.name : references.get(mention.id)!.title;
    rewritten = rewritten.slice(0, mention.index) + `@"${title}"` + rewritten.slice(mention.index + mention.fullMatch.length);
  }
  return {
    text: rewritten,
    context: {
      ...(references.size ? { sessionReferences: [...references.values()] } : {}),
      ...(profiles.size ? { profileReferences: [...profiles.values()] } : {}),
    },
  };
}
