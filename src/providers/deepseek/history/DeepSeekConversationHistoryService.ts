import type {
  ProviderConversationHistoryService,
  ProviderConversationSessionAvailability,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '@/core/providers/types';
import { isRecord } from '@/utils/plainData';

import { encodeDeepSeekModelId } from '../models';
import { type DeepSeekReader, DeepSeekRemoteError } from '../remote/DeepSeekRemoteClient';
import { type DeepSeekExecutionContext, toDeepSeekHostPath } from '../runtime/DeepSeekExecutionContext';
import { isSameDeepSeekHome } from '../runtime/DeepSeekHome';
import type { DeepSeekHost } from '../runtime/DeepSeekHost';
import { decodeDeepSeekCheckpoint, decodeDeepSeekState } from '../types';
import { loadDeepSeekHistory } from './DeepSeekHistoryStore';
import { readDeepSeekProjection } from './DeepSeekJournal';

export class DeepSeekConversationHistoryService implements ProviderConversationHistoryService {
  constructor(private readonly resolveHost: (context?: ProviderHistoryPathContext) => Promise<DeepSeekHost>) {}

  resolveSessionIdForConversation(input: ProviderSessionBinding | null): string | null {
    return input?.sessionId ?? decodeDeepSeekState(input?.providerState)?.pendingFork?.sessionId ?? null;
  }

  isPendingForkConversation(input: ProviderHistoryInput): boolean { return !!decodeDeepSeekState(input.providerState)?.pendingFork; }

  hasConversationModelRecoverySource(input: ProviderHistoryInput): boolean { return !!this.resolveSessionIdForConversation(input); }

  async recoverConversationModelSelection(input: ProviderHistoryInput, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<string | null> {
    const id = this.resolveSessionIdForConversation(input);
    if (!id) return null;
    return this.read(input, context, async client => {
      const projection = await readDeepSeekProjection(client, id);
      const selection = projection.values.modelSelection;
      if (!isRecord(selection)) return null;
      const model = selection.next ?? selection.lastUsed;
      return isRecord(model) && typeof model.provider === 'string' && typeof model.model === 'string'
        ? encodeDeepSeekModelId(model.provider, model.model) : null;
    }).catch(() => null);
  }

  async getConversationSessionAvailability(input: ProviderHistoryInput, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<ProviderConversationSessionAvailability> {
    const id = this.resolveSessionIdForConversation(input);
    if (!id) return 'unknown';
    try {
      await this.read(input, context, client => readDeepSeekProjection(client, id));
      return 'available';
    } catch (error) { return error instanceof DeepSeekRemoteError && error.code === 'session/missing' ? 'missing' : 'unknown'; }
  }

  async hydrateConversationHistory(input: ProviderHistoryInput, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<ProviderHistoryUpdate> {
    const id = this.resolveSessionIdForConversation(input);
    if (!id) return {};
    const state = decodeDeepSeekState(input.providerState);
    return this.read(input, context, async (client, execution) => {
      const projection = await readDeepSeekProjection(client, id);
      const cut = state?.pendingFork?.atSeq ?? projection.asOfSeq;
      if (cut > projection.asOfSeq) throw new Error('DeepSeek fork checkpoint is not present in native history.');
      const messages = await loadDeepSeekHistory(client, id, cut, path => toDeepSeekHostPath(path, execution));
      return { messages };
    });
  }

  /** The committed sequence of a live session, read cold and only from a Host that is already running. */
  async readNativeHistoryRevision(input: ProviderHistoryInput, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<string | null> {
    if (!input.sessionId || this.isPendingForkConversation(input)) return null;
    const id = input.sessionId;
    try {
      const host = await this.resolveHost(context);
      const asOfSeq = await host.readIfRunning((reader, home, execution) => {
        this.assertSameHome(input, home, execution);
        return readDeepSeekProjection(reader, id).then(projection => projection.asOfSeq);
      });
      return asOfSeq === undefined ? null : `seq:${asOfSeq}`;
    } catch { return null; }
  }

  buildForkProviderState(sourceSessionId: string, resumeAt: string, sourceProviderState?: Record<string, unknown>): Record<string, unknown> {
    const source = decodeDeepSeekState(sourceProviderState);
    if (!source) throw new Error('DeepSeek native storage and preset identity are required for a fork.');
    return { ...source, pendingFork: { sessionId: sourceSessionId, atSeq: decodeDeepSeekCheckpoint(resumeAt) } };
  }

  buildPersistedProviderState(input: ProviderHistoryInput): Record<string, unknown> | undefined {
    const state = decodeDeepSeekState(input.providerState);
    return state ? { ...state } : undefined;
  }

  private async read<T>(input: ProviderHistoryInput, context: ProviderHistoryPathContext | undefined, operation: (client: DeepSeekReader, execution?: DeepSeekExecutionContext) => Promise<T>): Promise<T> {
    const host = await this.resolveHost(context);
    return host.read((reader, home, execution) => {
      this.assertSameHome(input, home, execution);
      return operation(reader, execution);
    });
  }

  private assertSameHome(input: ProviderHistoryInput, home: string, execution?: DeepSeekExecutionContext): void {
    const state = decodeDeepSeekState(input.providerState);
    if (state && !isSameDeepSeekHome(state.home, home, execution?.target.platformOs === 'linux' ? 'linux' : undefined)) throw new Error('DeepSeek history belongs to a different native store. Restore the original store binding before continuing.');
  }
}
