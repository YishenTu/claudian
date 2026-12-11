import type { TargetLaunchSpec } from '@/core/process/execution-target/types';
import {
  type ACPClientConnection,
  type ACPInitializeResponse,
  type ACPLoadSessionRequest,
  type ACPLoadSessionResponse,
  ACPNativeProcess,
  type ACPNewSessionRequest,
  type ACPNewSessionResponse,
  type ACPPromptRequest,
  type ACPPromptResponse,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPSessionNotification,
  type ACPSetSessionModelRequest,
  type ACPSetSessionModelResponse,
  type ACPSetSessionModeRequest,
  type ACPSetSessionModeResponse,
} from '@/providers/acp';

export const ROVO_ACP_ARGS = ['acp'] as const;

export interface RovoNativeConnectionOptions {
  readonly launch: TargetLaunchSpec;
  readonly version: string;
  readonly requestPermission: (request: ACPRequestPermissionRequest) => Promise<ACPRequestPermissionResponse>;
}

/** One `rovo acp` process and its ACP JSON-RPC client. */
export class RovoNativeConnection {
  readonly launch: TargetLaunchSpec;
  private readonly listeners = new Set<(notification: ACPSessionNotification) => void>();
  private readonly native: ACPNativeProcess;

  constructor(options: RovoNativeConnectionOptions) {
    this.launch = options.launch;
    this.native = new ACPNativeProcess({
      launch: {
        args: options.launch.args,
        command: options.launch.command,
        cwd: options.launch.spawnCwd,
        env: options.launch.env,
        windowsVerbatimArguments: options.launch.windowsVerbatimArguments,
      },
      version: options.version,
      delegate: {
        onSessionNotification: notification => {
          for (const listener of this.listeners) listener(notification);
        },
        requestPermission: options.requestPermission,
      },
    });
  }

  private get client(): ACPClientConnection {
    return this.native.client;
  }

  initialize(): Promise<ACPInitializeResponse> {
    return this.client.initialize();
  }

  newSession(request: ACPNewSessionRequest): Promise<ACPNewSessionResponse> {
    return this.client.newSession(request);
  }

  loadSession(request: ACPLoadSessionRequest): Promise<ACPLoadSessionResponse> {
    return this.client.loadSession(request);
  }

  setModel(request: ACPSetSessionModelRequest): Promise<ACPSetSessionModelResponse> {
    return this.client.setModel(request);
  }

  setMode(request: ACPSetSessionModeRequest): Promise<ACPSetSessionModeResponse> {
    return this.client.setMode(request);
  }

  prompt(request: ACPPromptRequest): Promise<ACPPromptResponse> {
    return this.client.prompt(request);
  }

  cancel(sessionId: string): void {
    this.client.cancel({ sessionId });
  }

  isAlive(): boolean {
    return this.native.isAlive();
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.native.onClose(listener);
  }

  onNotification(listener: (notification: ACPSessionNotification) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  shutdown(): Promise<void> {
    return this.native.shutdown(() => this.listeners.clear());
  }
}
