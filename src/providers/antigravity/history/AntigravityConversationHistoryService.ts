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
 * Creates a native fork of a session after the turn containing `step` and returns the fork's id; the workspace owns
 * the process that does it.
 */
export type AntigravitySessionFork = (sourceSessionId: string, step: string) => Promise<string>;

/**
 * Native history is agy's full transcript; ACP replay drops tool results. A fork's transcript holds only its own steps,
 * so its history starts with the ancestor steps it inherited.
 */
export class AntigravityConversationHistoryService implements ProviderConversationHistoryService {
  constructor(private readonly forkSession: AntigravitySessionFork = async () => {
    throw new Error('Antigravity forking is unavailable.');
  }) {}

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

  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    return conversation?.sessionId ?? parseAntigravityProviderState(conversation?.providerState).forkSessionId ?? null;
  }

  /**
   * `resumeAt` is a step of the chosen reply: agy forks after the whole turn containing it, up to the next prompt.
   * The fork's history is its lineage up to there, read before forking so a source that keeps running cannot move it.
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
    const inheritedHistory = await resolveAntigravityForkInheritance(store.root, sourceSessionId, source.inheritedHistory ?? [], step);
    if (!inheritedHistory) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    await pathContext?.ensureWorkspace?.();
    const forkSessionId = await this.forkSession(sourceSessionId, resumeAt);
    const state: AntigravityProviderState = { forkSessionId, inheritedHistory };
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
