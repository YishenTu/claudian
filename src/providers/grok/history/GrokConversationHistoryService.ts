import type { ExecutionPathMapper } from '@/core/process/execution-target/types';
import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import { copyProviderHistoryState } from '@/core/providers/providerHistory';
import type { ChatMessage } from '@/core/types';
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
import type { GrokCLIBuildDetector } from '../runtime/GrokCLIBuildDetector';
import {
  buildPersistedGrokProviderState,
  parseGrokProviderState,
} from '../types';
import {
  attachGrokTurnStats,
  readGrokAgentHostRevision,
  readGrokAgentHostTurnUsage,
  resolveGrokAgentHostSessionDirectory,
} from './GrokAgentHostStore';
import { type GrokHistoryEnvironment, resolveGrokHistoryEnvironment } from './GrokHistoryEnvironment';
import { resolveGrokSessionDirectory } from './GrokHistoryPathResolver';
import { loadGrokHistory, parseGrokReplayHistory, readGrokHistoryRevision } from './GrokHistoryStore';
import type { GrokReplayReader } from './GrokReplayReader';

/** What a history read needs of the Grok workspace. */
export interface GrokHistoryWorkspace {
  readonly cliBuild: Pick<GrokCLIBuildDetector, 'detect' | 'lastKnown'>;
  readonly replayReader: Pick<GrokReplayReader, 'read'>;
}

export interface GrokConversationHistoryServiceOptions {
  /** History reads can run before the workspace starts; null when it cannot. */
  readonly getWorkspace: (context?: ProviderHistoryPathContext) => Promise<GrokHistoryWorkspace | null | undefined>;
}

/**
 * Where a conversation's history is: Grok 1.x saves it in `updates.jsonl`; on Grok Build unified only a load replays
 * it. Without a CLI version there is no telling.
 */
type GrokHistoryStore =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'unified'; readonly reader: Pick<GrokReplayReader, 'read'> }
  | { readonly kind: 'unknown' };

const GROK_PROVIDER_STATE_KEYS = [
  'sessionStoreKey',
  'historySessionId',
  'historyResumeAt',
  'forkSource',
  'forkSourceSessionDirectory',
  'nativeConversationContextEstablished',
  'sessionDirectory',
] as const;

/** Can launch a WSL shell: resolve it only once a conversation has native history to locate. */
async function resolveHistoryStore(
  pathContext: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
  vaultPath: string | null,
) {
  const historyContext = await resolveGrokHistoryEnvironment({ ...pathContext, vaultPath });
  const pathMapper = historyContext.target ? createExecutionPathMapper(historyContext.target) : undefined;
  return { historyContext, pathMapper };
}

export class GrokConversationHistoryService implements ProviderConversationHistoryService {
  constructor(private readonly options: GrokConversationHistoryServiceOptions) {}

  async hydrateConversationHistory(
    input: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
  ): Promise<ProviderHistoryUpdate> {
    const conversation = copyProviderHistoryState(input);
    const state = parseGrokProviderState(conversation.providerState);
    if (this.isPendingForkConversation(conversation)) {
      if (!pathContext) {
        return conversation;
      }
      const forkSource = state.forkSource!;
      const store = await this.#resolveStore(pathContext);
      if (store.kind !== 'legacy') {
        if (conversation.messages.length > 0) return conversation;
        return await this.#hydrateFromReplay(
          conversation, store, forkSource.sessionId, forkSource.resumeAt, await resolveHistoryStore(pathContext, vaultPath),
        );
      }
      const { historyContext, pathMapper } = await resolveHistoryStore(pathContext, vaultPath);
      const sourceSessionDirectory = await resolveGrokSessionDirectory(
        state.forkSourceSessionDirectory,
        forkSource.sessionId,
        vaultPath,
        historyContext,
      );
      if (sourceSessionDirectory && sourceSessionDirectory !== state.forkSourceSessionDirectory) {
        conversation.providerState = mergePersistedProviderState(
          conversation.providerState,
          GROK_PROVIDER_STATE_KEYS,
          buildPersistedGrokProviderState({
            ...state,
            forkSourceSessionDirectory: sourceSessionDirectory,
          }) as Record<string, unknown> | undefined,
        );
      }
      if (conversation.messages.length > 0) return conversation;
      if (!sourceSessionDirectory) {
        return conversation;
      }
      const parsed = await loadGrokHistory(
        sourceSessionDirectory,
        forkSource.sessionId,
        forkSource.resumeAt,
        pathMapper,
      );
      if (parsed.messages.length === 0) {
        return conversation;
      }
      conversation.messages = parsed.messages;
      return conversation;
    }

    const sessionId = conversation.sessionId ?? state.historySessionId;
    if (!sessionId || !pathContext) {
      return conversation;
    }
    const store = await this.#resolveStore(pathContext);
    if (store.kind !== 'legacy') {
      const resumeAt = conversation.sessionId ? undefined : state.historyResumeAt;
      return await this.#hydrateFromReplay(conversation, store, sessionId, resumeAt, await resolveHistoryStore(pathContext, vaultPath));
    }
    const { historyContext, pathMapper } = await resolveHistoryStore(pathContext, vaultPath);
    const sessionDirectory = await resolveGrokSessionDirectory(
      state.sessionDirectory,
      sessionId,
      vaultPath,
      historyContext,
    );
    // An unresolved locator stays recorded: history reads never change the binding.
    if (sessionDirectory && sessionDirectory !== state.sessionDirectory) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        GROK_PROVIDER_STATE_KEYS,
        buildPersistedGrokProviderState({
          ...state,
          sessionDirectory,
        }) as Record<string, unknown> | undefined,
      );
    }
    if (!sessionDirectory) {
      return conversation;
    }


    const parsed = await loadGrokHistory(sessionDirectory, sessionId, conversation.sessionId ? undefined : state.historyResumeAt, pathMapper);
    if (parsed.messages.length === 0) {
      return conversation;
    }
    conversation.messages = parsed.messages;
    const hydratedState = parseGrokProviderState(conversation.providerState);
    if (conversation.sessionId && hydratedState.nativeConversationContextEstablished === false) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        GROK_PROVIDER_STATE_KEYS,
        buildPersistedGrokProviderState({
          ...hydratedState,
          nativeConversationContextEstablished: true,
        }) as Record<string, unknown> | undefined,
      );
    }
    return conversation;
  }

  /** `knownOnly` checks no version: a revision read starts no process, so it goes by the build last found. */
  async #resolveStore(
    pathContext: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
    { knownOnly = false } = {},
  ): Promise<GrokHistoryStore> {
    const workspace = await this.options.getWorkspace(pathContext as ProviderHistoryPathContext);
    // Without the workspace there is no CLI check, and no telling.
    if (!workspace) return { kind: 'unknown' };
    const build = knownOnly ? workspace.cliBuild.lastKnown : await workspace.cliBuild.detect();
    return build === 'unified' ? { kind: 'unified', reader: workspace.replayReader } : { kind: build ?? 'unknown' };
  }

  /** Grok Build unified history, which only a load of the session replays. */
  async #hydrateFromReplay(
    conversation: ProviderHistoryInput & ProviderHistoryUpdate,
    store: Exclude<GrokHistoryStore, { kind: 'legacy' }>,
    sessionId: string,
    resumeAt: string | undefined,
    { historyContext, pathMapper }: { historyContext: GrokHistoryEnvironment; pathMapper: ExecutionPathMapper | undefined },
  ): Promise<ProviderHistoryUpdate> {
    const read = store.kind === 'unified'
      ? await store.reader.read(sessionId)
      : { kind: 'unavailable' as const, reason: t('chat.grok.cliVersionUnreadable') };
    if (read.kind === 'missing') return conversation;
    if (read.kind === 'unavailable') {
      // A seed no session has saved yet is still the best history; otherwise the failure shows in its place.
      if (conversation.messages.length === 0) {
        conversation.messages = [createHistoryNotice(sessionId, 'unavailable', t('chat.grok.historyUnavailable', { reason: read.reason }))];
      }
      return conversation;
    }
    const parsed = parseGrokReplayHistory(sessionId, read.replay, pathMapper, resumeAt);
    if (parsed.messages.length === 0) return conversation;
    // The replay carries no usage; the session's own record of its turns does.
    const agentHostDirectory = await resolveGrokAgentHostSessionDirectory(sessionId, historyContext);
    const turns = agentHostDirectory ? await readGrokAgentHostTurnUsage(agentHostDirectory) : null;
    if (turns) attachGrokTurnStats(parsed.messages, turns);
    // A cut-short replay pages back from its latest turns (`_x.ai/session/turns/list`); the notice marks what is left out.
    conversation.messages = read.complete
      ? parsed.messages
      : [createHistoryNotice(sessionId, 'partial', t('chat.grok.historyPartial')), ...parsed.messages];
    const state = parseGrokProviderState(conversation.providerState);
    if (conversation.sessionId && state.nativeConversationContextEstablished === false) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        GROK_PROVIDER_STATE_KEYS,
        buildPersistedGrokProviderState({ ...state, nativeConversationContextEstablished: true }) as Record<string, unknown> | undefined,
      );
    }
    return conversation;
  }

  async readNativeHistoryRevision(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
  ): Promise<string | null> {
    // Only the live session is observed; retired locators and pending forks have frozen history.
    if (!conversation.sessionId || !pathContext) return null;
    try {
      const store = await this.#resolveStore(pathContext, { knownOnly: true });
      if (store.kind === 'unknown') return null;
      const historyContext: GrokHistoryEnvironment = await resolveGrokHistoryEnvironment({ ...pathContext, vaultPath });
      if (store.kind === 'unified') {
        const agentHostDirectory = await resolveGrokAgentHostSessionDirectory(conversation.sessionId, historyContext);
        return agentHostDirectory ? await readGrokAgentHostRevision(agentHostDirectory) : null;
      }
      const sessionDirectory = await resolveGrokSessionDirectory(
        parseGrokProviderState(conversation.providerState).sessionDirectory,
        conversation.sessionId,
        vaultPath,
        historyContext,
      );
      return sessionDirectory ? await readGrokHistoryRevision(sessionDirectory) : null;
    } catch {
      return null;
    }
  }

  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    const state = parseGrokProviderState(conversation?.providerState);
    return conversation?.sessionId ?? state.forkSource?.sessionId ?? null;
  }

  isPendingForkConversation(conversation: ProviderHistoryInput): boolean {
    const state = parseGrokProviderState(conversation.providerState);
    return Boolean(state.forkSource && !conversation.sessionId);
  }

  buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
  ): Record<string, unknown> {
    const sourceState = parseGrokProviderState(sourceProviderState);
    return (buildPersistedGrokProviderState({
      forkSource: { resumeAt, sessionId: sourceSessionId },
      ...(sourceState.sessionDirectory || sourceState.forkSourceSessionDirectory
        ? {
          forkSourceSessionDirectory: sourceState.sessionDirectory
            ?? sourceState.forkSourceSessionDirectory,
        }
        : {}),
    }) as Record<string, unknown> | undefined) ?? {};
  }

  buildPersistedProviderState(
    conversation: ProviderHistoryInput,
  ): Record<string, unknown> | undefined {
    return mergePersistedProviderState(
      conversation.providerState,
      GROK_PROVIDER_STATE_KEYS,
      buildPersistedGrokProviderState(
        parseGrokProviderState(conversation.providerState),
      ) as Record<string, unknown> | undefined,
    );
  }
}

/** Says what Grok Build could not load: the history, or its earlier part. */
function createHistoryNotice(sessionId: string, kind: 'partial' | 'unavailable', content: string): ChatMessage {
  return {
    content,
    contentBlocks: [{ content, type: 'text' }],
    id: `grok-history-${kind}-${sessionId.replace(/[^\w.-]/g, '-').slice(0, 120)}`,
    role: 'assistant',
    timestamp: Date.now(),
  };
}
