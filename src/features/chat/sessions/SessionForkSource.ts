import { Notice } from 'obsidian';

import { resolveConversationModel } from '@/core/providers/conversationModel';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import {
  type ChatMessage,
  isCanonicalUserMessage,
} from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ForkContext, ForkSourceCapture } from '@/features/chat/conversation/forkSourceTypes';
import type { ChatSessionRuntime, SessionIdentity } from '@/features/chat/sessions/ChatSessionRuntime';
import { getSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionCapabilities, getSessionSelectedModel } from '@/features/chat/sessions/sessionSettings';
import type { ChatState } from '@/features/chat/state/ChatState';
import { findFullSessionForkPoint } from '@/features/chat/utils/fullSessionFork';
import { t } from '@/i18n/i18n';

/** A fork source whose session identifies where its settled history ends. */
export interface ForkSourceOwner extends SessionIdentity {
  readonly state: Pick<ChatState, 'isStreaming' | 'isRewinding' | 'messages'>;
  readonly executionCoordinator: ChatSessionRuntime['executionCoordinator'];
  settledTranscriptEnd(messages: readonly ChatMessage[]): number | null;
}

interface ForkSource {
  providerId?: ProviderId;
  sourceSessionId: string;
  sourceProviderState?: Record<string, unknown>;
  sourceSelectedModel?: string;
  sourceTitle?: string;
  linkedContentPath?: string;
  projectId?: string;
  roleId?: string;
}

/**
 * Whether a fork captured at this reply still describes the session. A checkpoint fork stays at its checkpoint; a
 * full-session fork copies the native session as it is, so the session must still end, settled, at this reply.
 */
export function isForkPointCurrent(session: ChatSessionRuntime, plugin: ChatFeatureHost, messageId: string | undefined): boolean {
  if (getSessionCapabilities(session, plugin).forkMode !== 'full-session') return true;
  const model = session.peekModel;
  return !session.isDisposed && !session.turns.isInFlight && !!model && !!messageId
    && findFullSessionForkPoint(model.state.messages, model.settledTranscriptEnd(model.state.messages)) === messageId;
}

/** Returns the provider-owned id of the transcript's latest completed assistant checkpoint. */
function findLatestAssistantCheckpoint(messages: readonly ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const assistantMessageId = messages[index].role === 'assistant' ? messages[index].assistantMessageId : undefined;
    if (assistantMessageId) return assistantMessageId;
  }
  return null;
}

function deepCloneMessages(messages: ChatMessage[]): ChatMessage[] {
  return structuredClone(messages);
}

/**
 * The history a fork may copy: everything before a running turn, whose reply can carry its native id before it
 * completes. Null while a running turn has not placed its submission yet, and for a full-session fork, which copies
 * the whole native session, whenever any turn runs.
 */
function settledForkHistory(tab: ForkSourceOwner, fullSession: boolean): ChatMessage[] | null {
  const { messages } = tab.state;
  const settledEnd = tab.settledTranscriptEnd(messages);
  if (settledEnd === null) return null;
  if (fullSession && (tab.state.isStreaming || settledEnd !== messages.length)) return null;
  return messages.slice(0, settledEnd);
}

async function resolveForkSource(
  tab: ForkSourceOwner,
  plugin: ChatFeatureHost,
  assistantCheckpointId: string,
): Promise<ForkSource | null> {
  const conversation = tab.conversationId
    ? plugin.getConversationMetadata(tab.conversationId)
    : null;

  if (!tab.providerId && !conversation?.providerId) return null;
  const fallback = async (): Promise<string | null> => ProviderRegistry
    .getConversationHistoryService(conversation?.providerId ?? tab.providerId!)
    .resolveSessionIdForConversation(conversation && {
      sessionId: conversation.sessionId,
      providerState: conversation.providerState,
      resumeAtMessageId: conversation.resumeAtMessageId,
    });
  const coordinatedSource = await tab.executionCoordinator.resolveForkSource(
    assistantCheckpointId,
    fallback,
  );
  const sourceSessionId = coordinatedSource?.sessionId ?? await fallback();

  if (!sourceSessionId) {
    return null;
  }

  const providerId = getSessionProviderId(tab, plugin, conversation);
  if (!providerId) return null;

  return {
    providerId,
    sourceSessionId,
    sourceProviderState: conversation?.providerState,
    sourceSelectedModel: conversation
      ? resolveConversationModel(plugin.settings, providerId, conversation).model
      : getSessionSelectedModel(tab, plugin) ?? undefined,
    sourceTitle: conversation?.title,
    linkedContentPath: conversation?.linkedContentPath,
    projectId: conversation?.projectId,
    roleId: conversation?.roleId,
  };
}

/**
 * Captures a side chat's source binding at the conversation's latest completed
 * assistant checkpoint and revalidates it across every await. While a main turn
 * runs, a checkpoint fork captures only the history before that turn; a
 * full-session fork needs a settled source ending at a reply. Callers own their
 * own user messaging; this never creates a conversation or provider session.
 */
export async function captureLatestCompletedForkSource<T extends ForkSourceOwner>(
  tab: T,
  plugin: ChatFeatureHost,
  isRuntimeLive: (tab: T) => boolean,
): Promise<ForkSourceCapture> {
  const { state } = tab;
  const sourceConversationId = tab.conversationId;

  if (!getSessionCapabilities(tab, plugin).supportsFork) {
    return { ok: false, reason: 'unsupported-provider' };
  }
  if (state.isRewinding) return { ok: false, reason: 'rewinding' };

  const fullSession = getSessionCapabilities(tab, plugin).forkMode === 'full-session';
  const msgs = settledForkHistory(tab, fullSession);
  if (!msgs) return { ok: false, reason: 'streaming' };
  if (msgs.length === 0) return { ok: false, reason: 'no-messages' };

  const latest = msgs.at(-1)!;
  const lastAssistantUuid = fullSession
    ? (findFullSessionForkPoint(msgs, msgs.length) ? latest.assistantMessageId ?? latest.id : null)
    : findLatestAssistantCheckpoint(msgs);
  if (!lastAssistantUuid) return { ok: false, reason: 'no-checkpoint' };
  // Fixed before any await: the source keeps streaming and may settle during preparation.
  const forkPointMessageId = latest.id;

  const source = await resolveForkSource(tab, plugin, lastAssistantUuid);
  if (!source) return { ok: false, reason: 'no-session' };
  if (!isRuntimeLive(tab) || tab.conversationId !== sourceConversationId) {
    return { ok: false, reason: 'stale-binding' };
  }

  return {
    context: {
      forkAtUserMessage: msgs.filter(isCanonicalUserMessage).length + 1,
      forkPointMessageId,
      linkedContentPath: source.linkedContentPath,
      projectId: source.projectId,
      roleId: source.roleId,
      providerId: source.providerId,
      resumeAt: lastAssistantUuid,
      sourceConversationId,
      sourceProviderState: source.sourceProviderState
        ? structuredClone(source.sourceProviderState)
        : undefined,
      sourceSelectedModel: source.sourceSelectedModel,
      sourceSessionId: source.sourceSessionId,
      sourceTitle: source.sourceTitle,
    },
    ok: true,
  };
}

export async function handleForkRequest<T extends ForkSourceOwner>(
  tab: T,
  plugin: ChatFeatureHost,
  assistantMessageId: string,
  forkRequestCallback: (forkContext: ForkContext) => Promise<void>,
  isRuntimeLive: (tab: T) => boolean,
): Promise<void> {
  const { state } = tab;
  const sourceConversationId = tab.conversationId;

  if (!getSessionCapabilities(tab, plugin).supportsFork) {
    new Notice('Fork is not supported by this provider.');
    return;
  }

  if (state.isRewinding) {
    new Notice(t('chat.rewind.inProgress'));
    return;
  }

  const assistantIdx = state.messages.findIndex(message => message.id === assistantMessageId && message.role === 'assistant');
  if (assistantIdx === -1) {
    new Notice(t('chat.fork.failed', { error: t('chat.fork.errorMessageNotFound') }));
    return;
  }

  // A full-session fork copies the whole native session, so it needs the latest reply but no native checkpoint.
  const fullSession = getSessionCapabilities(tab, plugin).forkMode === 'full-session';
  const msgs = settledForkHistory(tab, fullSession);
  if (!msgs || assistantIdx >= msgs.length) {
    new Notice(t('chat.fork.unavailableStreaming'));
    return;
  }
  // The fork target's source lease rechecks that the source stays settled at this reply.
  if (fullSession && findFullSessionForkPoint(msgs, msgs.length) !== assistantMessageId) {
    new Notice(t('chat.fork.unavailableNotLatest'));
    return;
  }

  const checkpoint = msgs[assistantIdx].assistantMessageId ?? (fullSession ? msgs[assistantIdx].id : undefined);
  if (!checkpoint) {
    new Notice(t('chat.fork.unavailableNoUuid'));
    return;
  }

  // Fixed before any await: a running turn may settle or rewrite later history meanwhile.
  const messages = deepCloneMessages(msgs.slice(0, assistantIdx + 1));
  const source = await resolveForkSource(tab, plugin, checkpoint);
  if (!source) {
    new Notice(t('chat.fork.failed', { error: t('chat.fork.errorNoSession') }));
    return;
  }
  if (!isRuntimeLive(tab) || tab.conversationId !== sourceConversationId) return;

  await forkRequestCallback({
    messages,
    providerId: source.providerId,
    sourceConversationId,
    sourceSessionId: source.sourceSessionId,
    sourceProviderState: source.sourceProviderState,
    sourceSelectedModel: source.sourceSelectedModel,
    resumeAt: checkpoint,
    sourceTitle: source.sourceTitle,
    forkAtUserMessage: messages.filter(isCanonicalUserMessage).length + 1,
    linkedContentPath: source.linkedContentPath,
    projectId: source.projectId,
    roleId: source.roleId,
  });
}
