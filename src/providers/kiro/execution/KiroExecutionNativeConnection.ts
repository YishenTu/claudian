import type {
  ACPClientConnection,
  ACPJSONRPCTransport} from '@/providers/acp';
import {
  type ACPLoadSessionRequest,
  type ACPLoadSessionResponse,
  ACPNativeProcess,
  type ACPNewSessionRequest,
  type ACPNewSessionResponse,
  type ACPPromptRequest,
  type ACPPromptResponse,
  type ACPSessionNotification,
  type ACPSetSessionConfigOptionRequest,
  type ACPSetSessionConfigOptionResponse,
} from '@/providers/acp';

import { KIRO_MCP_STATUS_METHOD, type KiroMCPStatus, parseKiroMCPStatus } from '../normalization/KiroMCPStatus';
import type {
  KiroExecutionNativeConnection,
  KiroExecutionNativeCreateOptions,
} from './KiroExecutionBackend';

/**
 * Implementation of KiroExecutionNativeConnection.
 *
 * Wraps an ACP subprocess running `kiro-cli acp` and provides
 * typed methods for session management and prompt execution.
 */
export class KiroExecutionNativeConnectionImpl implements KiroExecutionNativeConnection {
  private readonly native: ACPNativeProcess;
  private readonly listeners = new Set<Parameters<KiroExecutionNativeConnection['onNotification']>[0]>();
  private readonly mcpStatusListeners = new Set<(status: KiroMCPStatus) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: KiroExecutionNativeCreateOptions) {
    this.native = new ACPNativeProcess({
      launch: {
        args: options.args ?? ['acp', '--agent-engine', 'v3'],
        command: options.command,
        cwd: options.cwd,
        env: options.env,
      },
      version: options.version,
      delegate: {
        onSessionNotification: notification => this.notify(notification),
        requestPermission: request => options.requestPermission(request),
      },
    });
    this.unsubscribers.push(this.transport.onNotification(KIRO_MCP_STATUS_METHOD, (params) => {
      const status = parseKiroMCPStatus(params);
      if (!status) return;
      for (const listener of this.mcpStatusListeners) listener(status);
    }));
  }

  private get connection(): ACPClientConnection {
    return this.native.client;
  }

  private get transport(): ACPJSONRPCTransport {
    return this.native.transport;
  }

  cancel(sessionId: string): void {
    this.connection.cancel({ sessionId });
  }

  flush(): Promise<void> {
    return this.native.flush();
  }

  async initialize(): Promise<void> {
    const response = await this.connection.initialize();

    // Verify the ACP server supports the required capabilities
    const capabilities = response.agentCapabilities;
    if (!capabilities) {
      throw new Error('Kiro CLI did not report agent capabilities. Ensure you have the latest version of kiro-cli installed.');
    }
  }

  isAlive(): boolean {
    return this.native.isAlive();
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.native.onClose(listener);
  }

  loadSession(request: ACPLoadSessionRequest): Promise<ACPLoadSessionResponse> {
    return this.connection.loadSession(request);
  }

  newSession(request: ACPNewSessionRequest): Promise<ACPNewSessionResponse> {
    return this.connection.newSession(request);
  }

  onNotification(
    listener: Parameters<KiroExecutionNativeConnection['onNotification']>[0],
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onMCPStatus(listener: (status: KiroMCPStatus) => void): () => void {
    this.mcpStatusListeners.add(listener);
    return () => this.mcpStatusListeners.delete(listener);
  }

  prompt(request: ACPPromptRequest): Promise<ACPPromptResponse> {
    return this.connection.prompt(request);
  }

  setConfigOption(request: ACPSetSessionConfigOptionRequest): Promise<ACPSetSessionConfigOptionResponse> {
    return this.connection.setConfigOption(request);
  }

  shutdown(): Promise<void> {
    return this.native.shutdown(() => {
      while (this.unsubscribers.length > 0) {
        this.unsubscribers.pop()?.();
      }
      this.listeners.clear();
      this.mcpStatusListeners.clear();
    });
  }

  private notify(notification: ACPSessionNotification): void {
    for (const listener of this.listeners) {
      listener(notification);
    }
  }
}
