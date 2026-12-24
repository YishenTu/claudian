import type {
  ProviderConversationHistoryService,
  ProviderConversationSessionAvailability,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '../../../core/providers/types';
import { loadKiroHistory, resolveKiroSessionsRoot } from './KiroHistoryStore';

/**
 * Conversation history service for Kiro provider.
 *
 * Claudian keeps no messages of its own, so a reopened conversation shows the transcript kiro-cli saved
 * under `~/.kiro/sessions` (see `KiroHistoryStore`). ACP's standard `session/load` (wired in
 * `KiroExecutionSession`) resumes the native context, keyed by the generic `conversation.sessionId`.
 */
export class KiroConversationHistoryService implements ProviderConversationHistoryService {
  hasConversationModelRecoverySource(conversation: ProviderHistoryInput): boolean {
    return typeof conversation.providerState?.model === 'string';
  }

  async recoverConversationModelSelection(
    conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    _pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    const { model } = conversation.providerState ?? {};
    return typeof model === 'string' && model ? model : null;
  }

  async getConversationSessionAvailability(
    conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    _pathContext?: ProviderHistoryPathContext,
  ): Promise<ProviderConversationSessionAvailability> {
    // Whether a stored session id still loads is only known by trying `session/load`; this never
    // probes kiro-cli just to answer the question.
    return conversation.sessionId ? 'unknown' : 'missing';
  }

  async hydrateConversationHistory(
    conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    pathContext?: Pick<ProviderHistoryPathContext, 'environment'>,
  ): Promise<ProviderHistoryUpdate> {
    const native = conversation.sessionId
      ? await loadKiroHistory(resolveKiroSessionsRoot(pathContext?.environment ?? process.env), conversation.sessionId)
      : null;
    // Without a readable transcript, whatever the conversation already holds stays.
    return { messages: native ?? [...conversation.messages] };
  }

  async readNativeHistoryRevision(
    _conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    _pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    // Kiro doesn't expose a cheap history revision check
    return null;
  }

  resolveSessionIdForConversation(
    conversation: ProviderSessionBinding | null,
  ): string | null {
    return conversation?.sessionId ?? null;
  }

  isPendingForkConversation(_conversation: ProviderHistoryInput): boolean {
    // Kiro doesn't support forking yet
    return false;
  }

  buildForkProviderState(
    _sourceSessionId: string,
    _resumeAt: string,
    _sourceProviderState?: Record<string, unknown>,
    _vaultPath?: string | null,
    _pathContext?: ProviderHistoryPathContext,
  ): Record<string, unknown> {
    // Kiro doesn't support forking
    return {};
  }

  deriveTranscriptProviderState(
    conversation: ProviderHistoryInput,
    _options?: {
      getNativeHistory?: () => { vaultPath: string | null; pathContext?: ProviderHistoryPathContext };
    },
  ): Record<string, unknown> | undefined {
    // Keep existing provider state
    return conversation.providerState;
  }

  buildPersistedProviderState(
    conversation: ProviderSessionBinding,
    _options?: {
      getNativeHistory?: () => { vaultPath: string | null; pathContext?: ProviderHistoryPathContext };
    },
  ): Record<string, unknown> | undefined {
    return conversation.providerState;
  }

  hasRedundantPersistedState(
    _conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    _pathContext?: ProviderHistoryPathContext,
  ): boolean {
    return false;
  }
}
