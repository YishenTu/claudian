import { copyProviderHistoryState } from '@/core/providers/providerHistory';
import { t } from '@/i18n/i18n';

import { mergePersistedProviderState } from '../../../core/providers/providerState';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryEnvironment,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '../../../core/providers/types';
import {
  ANTIGRAVITY_PROVIDER_STATE_KEYS,
  type AntigravityProviderState,
  buildPersistedAntigravityProviderState,
  parseAntigravityProviderState,
} from '../types';
import { resolveAntigravityNativeStore } from './AntigravityHistoryEnvironment';
import {
  loadAntigravityHistory,
  parseAntigravityStepId,
  readAntigravityHistoryRevision,
  resolveAntigravityForkInheritance,
} from './AntigravityHistoryStore';

/**
 * Native history is agy's full transcript; ACP replay drops tool results. A fork's transcript holds only its own steps,
 * so its history starts with the ancestor steps it inherited.
 */
export class AntigravityConversationHistoryService implements ProviderConversationHistoryService {
  async hydrateConversationHistory(
    input: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
  ): Promise<ProviderHistoryUpdate> {
    const conversation = copyProviderHistoryState(input);
    const state = parseAntigravityProviderState(conversation.providerState);
    const sessionId = conversation.sessionId ?? state.forkSessionId ?? state.historySessionId;
    const inherited = state.inheritedHistory ?? [];
    if ((!sessionId && inherited.length === 0) || !pathContext) return conversation;
    const store = await resolveAntigravityNativeStore({ ...pathContext, vaultPath });
    if (!store) return conversation;
    const segments = await Promise.all([
      ...inherited.map(segment => loadAntigravityHistory(store.root, segment.sessionId, store.pathMapper, segment.endStep)),
      sessionId ? loadAntigravityHistory(store.root, sessionId, store.pathMapper) : [],
    ]);
    const messages = segments.flat();
    if (messages.length === 0) return conversation;
    conversation.messages = messages;
    return conversation;
  }

  async readNativeHistoryRevision(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
  ): Promise<string | null> {
    // Only a live binding changes; a retired locator's history is frozen.
    if (!conversation.sessionId || !pathContext) return null;
    const store = await resolveAntigravityNativeStore({ ...pathContext, vaultPath });
    return store ? readAntigravityHistoryRevision(store.root, conversation.sessionId) : null;
  }

  /** The live binding, or before a fork's first send its source, whose step ids the fork's history carries. */
  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    const state = parseAntigravityProviderState(conversation?.providerState);
    return conversation?.sessionId ?? state.forkSessionId ?? state.forkSource?.sessionId ?? null;
  }

  /**
   * `resumeAt` is a step of the chosen reply: the child's first send forks after the whole turn containing it, up to
   * the next prompt. The fork's history is its lineage up to there.
   */
  async buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<Record<string, unknown>> {
    const store = pathContext ? await resolveAntigravityNativeStore({ ...pathContext, vaultPath }) : null;
    const step = parseAntigravityStepId(resumeAt);
    if (!store || step === null) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    const source = parseAntigravityProviderState(sourceProviderState);
    // A source that has not sent yet is only its inheritance; forking its own source there forks the same history.
    const bound = source.forkSource?.sessionId === sourceSessionId ? null : sourceSessionId;
    const inheritedHistory = await resolveAntigravityForkInheritance(store.root, bound, source.inheritedHistory ?? [], step);
    if (!inheritedHistory) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    const state: AntigravityProviderState = { forkSource: { resumeAt, sessionId: sourceSessionId }, inheritedHistory };
    return buildPersistedAntigravityProviderState(state) as Record<string, unknown>;
  }

  buildPersistedProviderState(conversation: ProviderHistoryInput): Record<string, unknown> | undefined {
    return mergePersistedProviderState(
      conversation.providerState,
      ANTIGRAVITY_PROVIDER_STATE_KEYS,
      buildPersistedAntigravityProviderState(parseAntigravityProviderState(conversation.providerState)) as Record<string, unknown> | undefined,
    );
  }
}
