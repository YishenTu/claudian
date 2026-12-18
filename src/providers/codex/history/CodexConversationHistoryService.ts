import { copyProviderHistoryState } from '@/core/providers/providerHistory';
import { readFileRevision } from '@/utils/fileRevision';

import type {
  ProviderConversationHistoryService,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryState,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '../../../core/providers/types';
import type { ChatMessage } from '../../../core/types';
import { decodeCodexConfig } from '../config';
import { encodeCodexModelSelectionId } from '../modelSelection';
import type { CodexPreviousSegment, CodexProviderState } from '../types';
import { getCodexState } from '../types';
import {
  CODEX_HISTORY_LOOKUP_TIMEOUT_MS,
  type CodexHistoryPathContext,
  getCodexArchivedTranscriptRoots,
  resolveCodexRolloutFile,
  resolveCodexTranscriptRootHint,
} from './CodexHistoryPathResolver';
import {
  type CodexParsedTurn,
  codexRewindGeneration,
  deriveCodexSessionsRootFromSessionPath,
  findCodexSessionFileAsync,
  parseCodexSessionFileAsync,
  parseCodexSessionTurns,
  parseCodexSessionTurnsThrough,
  readCodexSessionForkParent,
  readCodexSessionModel,
  readCodexSessionRecords,
} from './CodexHistoryStore';
import { hydrateCodexSubagentHistory } from './CodexSubagentHistory';

const RETIRED_CODEX_PROVIDER_STATE_KEYS: ReadonlySet<string> = new Set([
  'nativeConversationContextEstablished', // Retired marker written by earlier versions; dropped on the next write.
]);

/** Parsed transcript turns; a missing file has none, and other read failures reject. */
async function readSessionTurns(sessionFilePath: string, throughTurnId?: string): Promise<CodexParsedTurn[]> {
  return parseCodexSessionTurns(await readCodexSessionRecords(sessionFilePath) ?? [], throughTurnId);
}

async function readSessionModel(
  sessionFilePath: string | null,
  resumeAtTurnId?: string,
): Promise<string | null> {
  if (!sessionFilePath) return null;
  try {
    return await readCodexSessionModel(sessionFilePath, resumeAtTurnId);
  } catch {
    return null;
  }
}

/**
 * Earlier segments are display-only: unique ids across segments, and no native checkpoint ids,
 * so fork and rewind are offered only where the live thread can honor them.
 */
function toHistoryOnlyMessage(message: ChatMessage, segmentIndex: number): ChatMessage {
  const { assistantMessageId: _assistant, userMessageId: _user, ...visible } = message;
  return { ...visible, id: `codex-segment-${segmentIndex}:${message.id}` };
}

export class CodexConversationHistoryService implements ProviderConversationHistoryService {
  #pathContext(context: ProviderHistoryPathContext | undefined): CodexHistoryPathContext | undefined {
    if (!context) return undefined;
    const { config, environment, hostPlatform, vaultPath } = context;
    const { installationMethod, wslDistroOverride } = decodeCodexConfig(config);
    return { environment, hostPlatform, vaultPath, installation: { installationMethod, wslDistroOverride } };
  }

  hasConversationModelRecoverySource(conversation: ProviderHistoryInput): boolean {
    const state = getCodexState(conversation.providerState);
    return !!(
      state.threadId
      || conversation.sessionId
      || state.sessionFilePath
      || state.forkSource?.sessionId
      || state.forkSourceSessionFilePath
    );
  }

  async recoverConversationModelSelection(
    conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    historyPathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    const pathContext = this.#pathContext(historyPathContext);
    const state = getCodexState(conversation.providerState);
    const isPendingFork = this.isPendingForkConversation(conversation);
    const threadId = isPendingFork
      ? state.forkSource!.sessionId
      : (state.threadId ?? conversation.sessionId);
    const persistedPath = isPendingFork
      ? state.forkSourceSessionFilePath
      : state.sessionFilePath;
    const transcriptRootPath = resolveCodexTranscriptRootHint(
      isPendingFork
        ? state.forkSourceTranscriptRootPath
          ?? deriveCodexSessionsRootFromSessionPath(persistedPath)
        : state.transcriptRootPath
          ?? deriveCodexSessionsRootFromSessionPath(persistedPath),
      pathContext,
    );
    const deadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    if (!isPendingFork && state.forkSource && state.threadId) {
      const sourceSessionFile = await this.#resolveSourceSessionFile(
        state,
        pathContext,
        deadline,
      );
      if (
        !sourceSessionFile
        || !await readSessionModel(sourceSessionFile, state.forkSource.resumeAt)
      ) {
        return null;
      }
    }
    const resolvedPath = await resolveCodexRolloutFile(
      persistedPath,
      threadId,
      transcriptRootPath,
      pathContext,
      deadline,
    );
    const resumeAt = isPendingFork
      ? state.forkSource!.resumeAt
      : conversation.resumeAtMessageId;
    let model = await readSessionModel(resolvedPath, resumeAt);

    if (!model && threadId && !codexRewindGeneration(persistedPath ?? '')) {
      const archivedRoots = getCodexArchivedTranscriptRoots(
        pathContext,
        transcriptRootPath ? [transcriptRootPath] : [],
      );
      for (const archivedRoot of archivedRoots) {
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs === 0) break;
        const historicalPath = await findCodexSessionFileAsync(
          threadId,
          archivedRoot,
          remainingMs,
        );
        if (historicalPath && historicalPath !== resolvedPath) {
          model = await readSessionModel(historicalPath, resumeAt);
        }
        if (model) break;
      }
    }

    return model ? encodeCodexModelSelectionId(model) : null;
  }

  async hydrateConversationHistory(
    input: ProviderHistoryInput,
    _vaultPath: string | null,
    historyPathContext?: ProviderHistoryPathContext,
  ): Promise<ProviderHistoryUpdate> {
    const pathContext = this.#pathContext(historyPathContext);
    const conversation = copyProviderHistoryState(input);
    const lookupDeadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    const state = getCodexState(conversation.providerState);

    // Pending fork with existing in-memory messages: keep them as-is
    if (this.isPendingForkConversation(conversation) && conversation.messages.length > 0) {
      return conversation;
    }

    // The live thread is read first so unavailable earlier segments cannot exhaust its lookup budget.
    const currentMessages = await this.#hydrateCurrentSegment(
      conversation,
      state,
      pathContext,
      lookupDeadline,
    );
    const previousDeadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    const previousMessages: ChatMessage[] = [];
    const liveThreadId = state.threadId ?? conversation.sessionId;
    for (const [index, segment] of (state.previousSegments ?? []).entries()) {
      // The live thread already contains a segment that was rebound; render it once.
      if (segment.threadId && segment.threadId === liveThreadId) continue;
      const messages = await this.#readPreviousSegment(segment, pathContext, previousDeadline);
      previousMessages.push(...messages.map(message => toHistoryOnlyMessage(message, index)));
    }
    if (previousMessages.length === 0 && !currentMessages) {
      return conversation;
    }

    conversation.messages = [...previousMessages, ...(currentMessages ?? [])];
    return conversation;
  }

  /** Revision of the live thread's rollout; an established fork's live file is its child rollout. */
  async readNativeHistoryRevision(
    conversation: ProviderHistoryInput,
    _vaultPath: string | null,
    historyPathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    if (this.isPendingForkConversation(conversation)) return null;
    try {
      const pathContext = this.#pathContext(historyPathContext);
      const state = getCodexState(conversation.providerState);
      const threadId = state.threadId ?? conversation.sessionId ?? null;
      if (!threadId && !state.sessionFilePath) return null;
      const transcriptRootPath = resolveCodexTranscriptRootHint(
        state.transcriptRootPath ?? deriveCodexSessionsRootFromSessionPath(state.sessionFilePath),
        pathContext,
      );
      const sessionFilePath = await resolveCodexRolloutFile(
        state.sessionFilePath,
        threadId,
        transcriptRootPath,
        pathContext,
        Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS,
      );
      return sessionFilePath ? await readFileRevision(sessionFilePath) : null;
    } catch {
      return null;
    }
  }

  /**
   * Visible history of the live binding; null when it has no readable transcript. Path
   * corrections for the live thread are written back to the conversation's provider state.
   */
  async #hydrateCurrentSegment(
    conversation: ProviderHistoryState,
    state: CodexProviderState,
    pathContext: CodexHistoryPathContext | undefined,
    lookupDeadline: number,
  ): Promise<ChatMessage[] | null> {
    const transcriptRootPath = resolveCodexTranscriptRootHint(
      state.transcriptRootPath ?? deriveCodexSessionsRootFromSessionPath(state.sessionFilePath),
      pathContext,
    );

    // Pending fork without messages: hydrate from source transcript truncated at resumeAt
    if (this.isPendingForkConversation(conversation)) {
      return await this.#readPendingForkSegment(state, pathContext, lookupDeadline);
    }

    // Established fork: source prefix + fork-only turns
    if (state.forkSource && state.threadId) {
      const sourceSessionFile = await this.#resolveSourceSessionFile(
        state,
        pathContext,
        lookupDeadline,
      );
      // Without its source the checkpoint cannot be verified, so the child transcript is never shown whole.
      if (!sourceSessionFile) return null;
      const forkSessionFile = await resolveCodexRolloutFile(
        state.sessionFilePath,
        state.threadId,
        transcriptRootPath,
        pathContext,
        lookupDeadline,
      );
      // A missing fork child still shows its source prefix.
      const messages = await this.#readEstablishedForkMessages(
        state,
        sourceSessionFile,
        forkSessionFile,
        forkSessionFile ? await readSessionTurns(forkSessionFile) : [],
        transcriptRootPath,
        pathContext,
      );
      return messages && messages.length > 0 ? messages : null;
    }

    // Normal hydration
    const threadId = state.threadId ?? conversation.sessionId ?? null;
    const sessionFilePath = await resolveCodexRolloutFile(
      state.sessionFilePath,
      threadId,
      transcriptRootPath,
      pathContext,
      lookupDeadline,
    );
    const resolvedTranscriptRootPath = transcriptRootPath
      ?? deriveCodexSessionsRootFromSessionPath(sessionFilePath);

    if (!sessionFilePath) {
      return null;
    }

    if (sessionFilePath !== state.sessionFilePath) {
      conversation.providerState = {
        ...(conversation.providerState ?? {}),
        ...(threadId ? { threadId } : {}),
        sessionFilePath,
        ...(resolvedTranscriptRootPath ? { transcriptRootPath: resolvedTranscriptRootPath } : {}),
      };
    } else if (resolvedTranscriptRootPath && resolvedTranscriptRootPath !== state.transcriptRootPath) {
      conversation.providerState = {
        ...(conversation.providerState ?? {}),
        ...(threadId ? { threadId } : {}),
        transcriptRootPath: resolvedTranscriptRootPath,
      };
    }

    const sdkMessages = await parseCodexSessionFileAsync(sessionFilePath);
    if (sdkMessages.length === 0) {
      return codexRewindGeneration(sessionFilePath) ? [] : null;
    }

    await this.#hydrateSubagents(sdkMessages, sessionFilePath, resolvedTranscriptRootPath, pathContext);
    return sdkMessages;
  }

  /**
   * Rebuilds an invalidated segment as its live hydration would have shown it. Previous
   * segments are best-effort: a missing or unreadable transcript contributes nothing.
   */
  async #readPreviousSegment(
    segment: CodexPreviousSegment,
    pathContext: CodexHistoryPathContext | undefined,
    lookupDeadline: number,
  ): Promise<ChatMessage[]> {
    try {
      if (segment.forkSource && !segment.threadId) {
        return await this.#readPendingForkSegment(segment, pathContext, lookupDeadline) ?? [];
      }
      const transcriptRootPath = resolveCodexTranscriptRootHint(
        segment.transcriptRootPath ?? deriveCodexSessionsRootFromSessionPath(segment.sessionFilePath),
        pathContext,
      );
      const thread = await this.#readPreviousSegmentThread(
        segment,
        transcriptRootPath,
        pathContext,
        lookupDeadline,
      );
      if (!thread) {
        // A fork whose own transcript is gone still shows its source prefix, as live hydration did.
        return segment.forkSource
          ? await this.#readPendingForkSegment(segment, pathContext, lookupDeadline) ?? []
          : [];
      }
      const { sessionFile, turns } = thread;
      if (segment.forkSource) {
        const sourceSessionFile = await this.#resolveSourceSessionFile(
          segment,
          pathContext,
          lookupDeadline,
        );
        // As for the live thread, an unverifiable checkpoint shows nothing rather than the whole child.
        return sourceSessionFile
          ? await this.#readEstablishedForkMessages(
              segment,
              sourceSessionFile,
              sessionFile,
              turns,
              transcriptRootPath,
              pathContext,
            ) ?? []
          : [];
      }
      const messages = turns.flatMap(turn => turn.messages);
      await this.#hydrateSubagents(messages, sessionFile, transcriptRootPath, pathContext);
      return messages;
    } catch {
      return [];
    }
  }

  async #readPendingForkSegment(
    state: CodexPreviousSegment,
    pathContext: CodexHistoryPathContext | undefined,
    lookupDeadline: number,
  ): Promise<ChatMessage[] | null> {
    const sourceSessionFile = await this.#resolveSourceSessionFile(
      state,
      pathContext,
      lookupDeadline,
    );
    if (!sourceSessionFile) return null;

    const resumeAt = state.forkSource!.resumeAt;
    const turns = await readSessionTurns(sourceSessionFile, resumeAt);
    const truncated = this.#truncateTurnsAtCheckpoint(turns, resumeAt);
    if (!truncated) {
      return null;
    }
    const messages = truncated.flatMap(t => t.messages);
    await this.#hydrateSubagents(messages, sourceSessionFile, state.forkSourceTranscriptRootPath, pathContext);
    return messages;
  }

  /** Source prefix through the checkpoint plus fork-only turns; null when the checkpoint is missing. */
  async #readEstablishedForkMessages(
    state: CodexPreviousSegment,
    sourceSessionFile: string,
    forkSessionFile: string | null,
    forkTurns: CodexParsedTurn[],
    transcriptRootPath: string | null,
    pathContext: CodexHistoryPathContext | undefined,
  ): Promise<ChatMessage[] | null> {
    const resumeAt = state.forkSource!.resumeAt;
    const { turns: sourceTurns, throughTurns } = parseCodexSessionTurnsThrough(
      await readCodexSessionRecords(sourceSessionFile) ?? [],
      resumeAt,
    );
    const sourcePrefix = this.#truncateTurnsAtCheckpoint(throughTurns, resumeAt);
    if (!sourcePrefix) {
      return null;
    }
    const sourceTurnIds = new Set(sourceTurns.map(t => t.turnId).filter(Boolean));
    const forkOnlyTurns = forkTurns.filter(t => !t.turnId || !sourceTurnIds.has(t.turnId));

    const sourceMessages = sourcePrefix.flatMap(t => t.messages);
    const forkMessages = forkOnlyTurns.flatMap(t => t.messages);

    await this.#hydrateSubagents(sourceMessages, sourceSessionFile, state.forkSourceTranscriptRootPath, pathContext);
    if (forkSessionFile) {
      await this.#hydrateSubagents(forkMessages, forkSessionFile, transcriptRootPath, pathContext);
    }
    return [...sourceMessages, ...forkMessages];
  }

  /**
   * The segment's own thread turns. A saved path can go stale when Codex archives the rollout,
   * so a missing or empty transcript falls back to the archived roots.
   */
  async #readPreviousSegmentThread(
    segment: CodexPreviousSegment,
    transcriptRootPath: string | null,
    pathContext: CodexHistoryPathContext | undefined,
    lookupDeadline: number,
  ): Promise<{ sessionFile: string; turns: CodexParsedTurn[] } | null> {
    const resolved = await resolveCodexRolloutFile(
      segment.sessionFilePath,
      segment.threadId ?? null,
      transcriptRootPath,
      pathContext,
      lookupDeadline,
    );
    const resolvedTurns = resolved ? await readSessionTurns(resolved) : [];
    if (resolved && resolvedTurns.length > 0) return { sessionFile: resolved, turns: resolvedTurns };
    if (!segment.threadId || codexRewindGeneration(segment.sessionFilePath ?? '')) return null;

    for (const root of getCodexArchivedTranscriptRoots(
      pathContext,
      transcriptRootPath ? [transcriptRootPath] : [],
    )) {
      const remainingMs = Math.max(0, lookupDeadline - Date.now());
      if (remainingMs === 0) break;
      const archived = await findCodexSessionFileAsync(segment.threadId, root, remainingMs);
      if (!archived || archived === resolved) continue;
      const turns = await readSessionTurns(archived);
      if (turns.length > 0) return { sessionFile: archived, turns };
    }
    return null;
  }

  async #hydrateSubagents(
    messages: ChatMessage[], sessionFilePath: string, rootHint: string | null | undefined,
    pathContext?: CodexHistoryPathContext,
  ): Promise<void> {
    const root = resolveCodexTranscriptRootHint(rootHint ?? deriveCodexSessionsRootFromSessionPath(sessionFilePath), pathContext);
    await hydrateCodexSubagentHistory(messages, [
      ...(root ? [root] : []), ...getCodexArchivedTranscriptRoots(pathContext, root ? [root] : []),
    ], Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS);
  }

  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    if (!conversation) return null;
    const state = getCodexState(conversation.providerState);
    return state.threadId ?? conversation.sessionId ?? state.forkSource?.sessionId ?? null;
  }

  isPendingForkConversation(conversation: ProviderHistoryInput): boolean {
    const state = getCodexState(conversation.providerState);
    return !!state.forkSource && !state.threadId && !conversation.sessionId;
  }

  async buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    _vaultPath?: string | null,
    historyPathContext?: ProviderHistoryPathContext,
  ): Promise<Record<string, unknown>> {
    const pathContext = this.#pathContext(historyPathContext);
    const sourceState = getCodexState(sourceProviderState);
    const sourceTranscriptRootPath = sourceState.transcriptRootPath
      ?? deriveCodexSessionsRootFromSessionPath(sourceState.sessionFilePath);
    const providerState: CodexProviderState = {
      forkSource: { sessionId: sourceSessionId, resumeAt },
      // Earlier segments stay history-only; the fork shows them before its source prefix.
      ...(sourceState.previousSegments?.length
        ? { previousSegments: sourceState.previousSegments.map(segment => ({ ...segment })) }
        : {}),
      ...(sourceState.sessionToolVersion !== undefined ? { sessionToolVersion: sourceState.sessionToolVersion } : {}),
      ...(
        sourceState.workspaceDependencyToolVersion !== undefined
          ? { workspaceDependencyToolVersion: sourceState.workspaceDependencyToolVersion }
          : {}
      ),
      ...(sourceState.sessionFilePath ? { forkSourceSessionFilePath: sourceState.sessionFilePath } : {}),
      ...(
        sourceTranscriptRootPath
          ? { forkSourceTranscriptRootPath: sourceTranscriptRootPath }
          : {}
      ),
    };
    const deadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    let sourcePath = await this.#resolveSourceSessionFile(providerState, pathContext, deadline);
    let turns = sourcePath ? await readSessionTurns(sourcePath) : [];
    if (turns.length === 0) {
      const trustedRoot = resolveCodexTranscriptRootHint(sourceTranscriptRootPath, pathContext);
      const roots = [
        ...(trustedRoot ? [trustedRoot] : []),
        ...getCodexArchivedTranscriptRoots(pathContext, trustedRoot ? [trustedRoot] : []),
      ];
      for (const root of roots) {
        const candidate = await findCodexSessionFileAsync(
          sourceSessionId, root, Math.max(0, deadline - Date.now()),
        );
        if (!candidate || candidate === sourcePath) continue;
        sourcePath = candidate;
        turns = await readSessionTurns(candidate);
        if (turns.length > 0) break;
      }
    }
    if (!sourcePath || !turns.some(turn => turn.turnId === resumeAt)) {
      const inherited = await this.#resolveInheritedForkCheckpoint(
        sourcePath,
        sourceSessionId,
        sourceTranscriptRootPath,
        pathContext,
        resumeAt,
        deadline,
      );
      if (!inherited) {
        throw new Error(`Fork checkpoint not found: ${resumeAt}. Reload the source conversation and choose an available checkpoint.`);
      }
      // The chosen checkpoint lives on the fork ancestry: re-point the fork at the owning thread.
      providerState.forkSource = { sessionId: inherited.sessionId, resumeAt };
      providerState.forkSourceSessionFilePath = inherited.sessionFilePath;
      return providerState as Record<string, unknown>;
    }
    providerState.forkSourceSessionFilePath = sourcePath;
    return providerState as Record<string, unknown>;
  }

  buildPersistedProviderState(
    conversation: ProviderHistoryInput,
  ): Record<string, unknown> | undefined {
    const entries = Object.entries(getCodexState(conversation.providerState))
      .filter(([key, value]) => value !== undefined && !RETIRED_CODEX_PROVIDER_STATE_KEYS.has(key));
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  async #resolveSourceSessionFile(
    state: CodexPreviousSegment,
    pathContext?: CodexHistoryPathContext,
    lookupDeadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS,
  ): Promise<string | null> {
    if (!state.forkSource) return null;
    const sourceTranscriptRootPath = resolveCodexTranscriptRootHint(
      state.forkSourceTranscriptRootPath
        ?? deriveCodexSessionsRootFromSessionPath(state.forkSourceSessionFilePath),
      pathContext,
    );
    return await resolveCodexRolloutFile(
      state.forkSourceSessionFilePath,
      state.forkSource.sessionId,
      sourceTranscriptRootPath,
      pathContext,
      lookupDeadline,
    );
  }

  /**
   * A fork child inherits its source prefix by reference, so its own rollout only holds the turns it
   * owns. A checkpoint chosen from that prefix is resolved against the fork ancestry, bounded like
   * the other history lookups.
   */
  async #resolveInheritedForkCheckpoint(
    sourcePath: string | null,
    sourceSessionId: string,
    transcriptRootPath: string | null,
    pathContext: CodexHistoryPathContext | undefined,
    resumeAt: string,
    deadline: number,
  ): Promise<{ sessionId: string; sessionFilePath: string } | null> {
    let sessionId = sourceSessionId;
    let sessionFilePath = sourcePath;
    for (let depth = 0; depth < 8 && sessionFilePath; depth += 1) {
      let parentId: string | null;
      try {
        parentId = await readCodexSessionForkParent(sessionFilePath);
      } catch {
        // An unreadable header ends the walk; the caller surfaces the original lookup failure.
        return null;
      }
      if (!parentId || parentId === sessionId) return null;
      const parentPath = await resolveCodexRolloutFile(null, parentId, transcriptRootPath, pathContext, deadline);
      if (!parentPath) return null;
      if ((await readSessionTurns(parentPath)).some(turn => turn.turnId === resumeAt)) {
        return { sessionId: parentId, sessionFilePath: parentPath };
      }
      sessionId = parentId;
      sessionFilePath = parentPath;
    }
    return null;
  }

  #truncateTurnsAtCheckpoint(
    turns: CodexParsedTurn[],
    resumeAt: string,
  ): CodexParsedTurn[] | null {
    const checkpointIndex = turns.findIndex(turn => turn.turnId === resumeAt);
    if (checkpointIndex < 0) {
      return null;
    }

    return turns.slice(0, checkpointIndex + 1);
  }
}
