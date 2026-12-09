import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter, once } from 'node:events';

import { createNativeRPCPeer } from '@test/helpers/providers/NativeRPCTestProcess';

/** A `kiro-cli acp` peer; the production process wrapper and ACP transport stay real. */
export class KiroNativeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly promptRequests: Record<string, unknown>[] = [];
  readonly #received = new EventEmitter();
  sessionId = 'sess_new';
  promptImplementation = async (): Promise<Record<string, unknown>> => ({ stopReason: 'end_turn' });
  /** Runs before kiro-cli answers `session/new`; its notifications reach the client first. */
  onNewSession: () => void = () => {};

  constructor() {
    const peer = createNativeRPCPeer(async (method, params) => {
      switch (method) {
        // kiro-cli 3.9.0 answers `initialize` with these capabilities.
        case 'initialize': return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } },
        };
        case 'session/new':
          this.onNewSession();
          return { sessionId: this.sessionId };
        case 'session/load': return { sessionId: params.sessionId };
        case 'session/set_config_option': return { configOptions: [] };
        case 'session/prompt':
          this.promptRequests.push(params);
          this.#received.emit('session/prompt');
          return this.promptImplementation();
        default: throw new Error(`Unexpected native method: ${method}`);
      }
    });
    this.child = peer.child;
  }

  /** Resolves once kiro-cli has received `count` prompts. */
  async whenPrompted(count = 1): Promise<void> {
    while (this.promptRequests.length < count) await once(this.#received, 'session/prompt');
  }

  /** Publishes a notification as kiro-cli sends it. */
  notify(method: string, params: unknown): void {
    this.child.stdout.push(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }
}
