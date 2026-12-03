import { copyProviderHistoryState } from '@/core/providers/providerHistory';
import { t } from '@/i18n/i18n';

import { mergePersistedProviderState } from '../../../core/providers/providerState';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryEnvironment,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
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
  readAntigravityHistoryRevision,
  readAntigravityTranscriptEnd,
} from './AntigravityHistoryStore';

/** Creates a native fork of a session and returns the fork's id; the workspace owns the process that does it. */
export type AntigravitySessionFork = (sourceSessionId: string) => Promise<string>;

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
    const forkState = parseAntigravityProviderState(conversation.providerState);
    const sessionId = conversation.sessionId ?? forkState.forkSessionId ?? forkState.historySessionId;
    const inherited = forkState.inheritedHistory ?? [];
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
    const state = parseAntigravityProviderState(conversation.providerState);
    // A transcript under the live binding proves agy holds the conversation context.
    if (conversation.sessionId && state.nativeConversationContextEstablished === false) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        ANTIGRAVITY_PROVIDER_STATE_KEYS,
        buildPersistedAntigravityProviderState({ ...state, nativeConversationContextEstablished: true }) as
          Record<string, unknown> | undefined,
      );
    }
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

  resolveSessionIdForConversation(conversation: ProviderHistoryInput | null): string | null {
    return conversation?.sessionId ?? parseAntigravityProviderState(conversation?.providerState).forkSessionId ?? null;
  }

  /** Forks are created natively before the conversation exists, so none is pending. */
  isPendingForkConversation(): boolean {
    return false;
  }

  /**
   * agy forks the whole session, so forking is offered only on the latest reply and happens now, before the source
   * can take another turn. The fork point is where the source's transcript ends.
   */
  async buildForkProviderState(
    sourceSessionId: string,
    _resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<Record<string, unknown>> {
    const store = pathContext ? await resolveAntigravityNativeStore({ ...pathContext, vaultPath }) : null;
    if (!store) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    const source = parseAntigravityProviderState(sourceProviderState);
    const inherited = source.inheritedHistory ?? [];
    // Only a fork nobody has prompted has no steps of its own; it ends where its inheritance ends. Any other source
    // without a transcript would record an empty boundary and lose the history agy still holds.
    const endStep = await readAntigravityTranscriptEnd(store.root, sourceSessionId)
      ?? (source.forkSessionId === sourceSessionId ? inherited.at(-1)?.endStep : undefined);
    if (endStep === undefined) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    await pathContext?.ensureWorkspace?.();
    const forkSessionId = await this.forkSession(sourceSessionId);
    const state: AntigravityProviderState = {
      forkSessionId,
      inheritedHistory: [...inherited, { endStep, sessionId: sourceSessionId }],
      nativeConversationContextEstablished: true,
    };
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
