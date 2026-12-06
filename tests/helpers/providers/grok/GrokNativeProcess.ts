import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter, once } from 'node:events';

import { createNativeRPCPeer } from '@test/helpers/providers/NativeRPCTestProcess';

import type { ACPLoadSessionRequest, ACPNewSessionRequest, ACPNewSessionResponse, ACPPromptRequest,
  ACPSetSessionModelRequest, ACPSetSessionModeRequest } from '@/providers/acp';

/** Raw peer responses and notifications, recorded after the real ACP transport serializes them. */
export class GrokNativeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly request: (method: string, params: unknown) => Promise<unknown>;
  readonly loadRequests: ACPLoadSessionRequest[] = [];
  readonly closeRequests: Record<string, unknown>[] = [];
  readonly modeRequests: ACPSetSessionModeRequest[] = [];
  readonly modelRequests: ACPSetSessionModelRequest[] = [];
  readonly newRequests: ACPNewSessionRequest[] = [];
  readonly promptRequests: ACPPromptRequest[] = [];
  readonly forkCalls: Record<string, unknown>[] = [];
  readonly rewindCalls: Record<string, unknown>[] = [];
  shutdownCalls = 0;
  readonly cancelNotifications: Record<string, unknown>[] = [];
  readonly queueRemovals: Record<string, unknown>[] = [];
  /** `_x.ai/task/kill` and `_x.ai/subagent/cancel` requests, in order. */
  readonly stopRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly #received = new EventEmitter();
  /** Called on `session/cancel`, as Grok answers the cancelled prompt. */
  onCancel: () => void = () => {};
  /** Called on `_x.ai/queue/remove`, as Grok answers the removed prompt. */
  onQueueRemove: () => void = () => {};
  readonly commandRequests: Record<string, unknown>[] = [];
  readonly deleteRequests: Record<string, unknown>[] = [];
  commandsImplementation: () => unknown | Promise<unknown> = () => { throw new Error('Unexpected command discovery'); };
  newImplementation = async (_request: ACPNewSessionRequest): Promise<ACPNewSessionResponse> => ({ sessionId: 'session-new' });
  loadImplementation = async (request: ACPLoadSessionRequest): Promise<unknown> => ({ sessionId: request.sessionId });
  modelImplementation = async (): Promise<unknown> => ({});
  promptImplementation = async (): Promise<Record<string, unknown>> => ({ stopReason: 'end_turn' });
  readonly interjectRequests: Record<string, unknown>[] = [];
  /** Grok answers `_x.ai/interject` once it has queued the steer. */
  interjectImplementation = async (): Promise<unknown> => ({ result: { status: 'queued' } });
  forkImplementation = async (params: Record<string, unknown>): Promise<Record<string, unknown>> => ({
    newCwd: params.newCwd, newSessionId: 'session-forked', parentSessionId: params.sourceSessionId,
  });
  rewindImplementation = async (params: Record<string, unknown>): Promise<Record<string, unknown>> => ({
    success: true, targetPromptIndex: params.targetPromptIndex, mode: params.mode,
    cleanFiles: ['note.md'], conflicts: [], error: null, revertedFiles: [],
  });

  constructor() {
    // ACP requests arrive as decoded external JSON records; the casts bridge that wire shape to
    // the SDK request interfaces (which lack the record index signature), not partial owned fixtures.
    const peer = createNativeRPCPeer(async (method, params) => {
      switch (method) {
        case 'initialize': return {
          protocolVersion: 1, agentCapabilities: { loadSession: true,
            _meta: { 'x.ai/hooks': { blockingEvents: ['pre_tool_use'], decisions: ['deny'] } } },
        };
        case '_x.ai/commands/list':
          this.commandRequests.push(params);
          return this.commandsImplementation();
        case 'session/load':
          this.loadRequests.push(params as unknown as ACPLoadSessionRequest);
          return this.loadImplementation(params as unknown as ACPLoadSessionRequest);
        case 'session/close':
          this.closeRequests.push(params);
          return { _meta: { 'x.ai/closeOutcome': 'closed' } };
        case 'session/new':
          this.newRequests.push(params as unknown as ACPNewSessionRequest);
          return this.newImplementation(params as unknown as ACPNewSessionRequest);
        case 'session/set_model':
          this.modelRequests.push(params as unknown as ACPSetSessionModelRequest);
          return this.modelImplementation();
        case 'session/set_mode':
          this.modeRequests.push(params as unknown as ACPSetSessionModeRequest);
          return {};
        case 'session/prompt':
          this.promptRequests.push(params as unknown as ACPPromptRequest);
          this.#received.emit('session/prompt');
          return this.promptImplementation();
        case '_x.ai/session/fork':
          this.forkCalls.push(params);
          return this.forkImplementation(params);
        case '_x.ai/interject':
          this.interjectRequests.push(params);
          return this.interjectImplementation();
        case '_x.ai/task/kill':
          this.stopRequests.push({ method, params });
          return { outcome: 'killed' };
        case '_x.ai/subagent/cancel':
          this.stopRequests.push({ method, params });
          return { cancelled: true };
        case '_x.ai/session/delete':
          this.deleteRequests.push(params);
          return { success: true };
        case '_x.ai/rewind/execute':
          this.rewindCalls.push(params);
          return this.rewindImplementation(params);
        default: throw new Error('Unexpected native method: ' + method);
      }
    }, (method, params) => {
      if (method === 'session/cancel') {
        this.cancelNotifications.push(params);
        this.onCancel();
      } else if (method === '_x.ai/queue/remove') {
        this.queueRemovals.push(params);
        this.onQueueRemove();
      }
      this.#received.emit(method);
    });
    this.child = peer.child;
    this.request = (method, params) => peer.request(method, params);
    this.child.on('exit', () => { this.shutdownCalls += 1; });
  }

  /** Resolves once Grok has received `count` prompts. */
  async whenPrompted(count: number): Promise<void> {
    while (this.promptRequests.length < count) await once(this.#received, 'session/prompt');
  }

  /** Resolves once Grok has received `count` notifications of `method`. */
  async whenNotified(method: 'session/cancel' | '_x.ai/queue/remove', count = 1): Promise<void> {
    const received = method === 'session/cancel' ? this.cancelNotifications : this.queueRemovals;
    while (received.length < count) await once(this.#received, method);
  }

  /** Publishes a captured notification frame as Grok sent it. */
  notify(method: string, params: unknown): void {
    this.child.stdout.push(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  /**
   * Publishes a session update: `standard` over ACP, `extension` on the xAI update alias, and
   * `notification` as Grok 1.0.77 sends its extension updates live, on `_x.ai/session_notification`
   * with the session notification as its bare params.
   */
  emit(
    update: Record<string, unknown>, source: 'extension' | 'standard' | 'notification' = 'standard',
    metadata?: Record<string, unknown>, sessionId = 'session-existing',
  ): void {
    this.child.stdout.push(JSON.stringify({ jsonrpc: '2.0',
      method: { standard: 'session/update', extension: '_x.ai/session/update', notification: '_x.ai/session_notification' }[source],
      params: { sessionId, update, ...(metadata ? { _meta: metadata } : {}) },
    }) + '\n');
  }
}
