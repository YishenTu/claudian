import type {
  ACPLoadSessionRequest,
  ACPLoadSessionResponse,
  ACPNewSessionRequest,
  ACPNewSessionResponse,
  ACPPromptRequest,
  ACPPromptResponse,
  ACPRequestPermissionRequest,
  ACPRequestPermissionResponse,
  ACPSessionNotification,
  ACPSetSessionConfigOptionRequest,
  ACPSetSessionConfigOptionResponse,
} from '@/providers/acp';

import type {
  ProviderExecutionBackend,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { KiroMCPStatus } from '../normalization/KiroMCPStatus';
import { KIRO_PROVIDER_ID } from '../types';
import { KiroExecutionSession } from './KiroExecutionSession';

/**
 * Native connection interface for Kiro CLI.
 * Wraps the ACP process and provides typed methods for session management.
 */
export interface KiroExecutionNativeConnection {
  cancel(sessionId: string): void;
  flush?(): Promise<void>;
  initialize(): Promise<void>;
  isAlive?(): boolean;
  loadSession(request: ACPLoadSessionRequest): Promise<ACPLoadSessionResponse>;
  newSession(request: ACPNewSessionRequest): Promise<ACPNewSessionResponse>;
  onNotification(
    listener: (notification: ACPSessionNotification) => void,
  ): () => void;
  onClose?(listener: (error?: Error) => void): () => void;
  /** kiro-cli's `_kiro/mcp/status` reports for the MCP servers it connects. */
  onMCPStatus(listener: (status: KiroMCPStatus) => void): () => void;
  prompt(request: ACPPromptRequest): Promise<ACPPromptResponse>;
  /**
   * The V3 engine exposes model and workflow-mode selection as session config options
   * (`configId: 'model' | 'mode'`), not `session/set_model` — a real v3.9.0 build rejects that
   * method with an internal "no persistence classification" error.
   */
  setConfigOption(request: ACPSetSessionConfigOptionRequest): Promise<ACPSetSessionConfigOptionResponse>;
  shutdown(): Promise<void>;
}

/**
 * Factory interface for creating native Kiro CLI connections.
 */
export interface KiroExecutionNativeFactory {
  create(options: KiroExecutionNativeCreateOptions): KiroExecutionNativeConnection;
}

export interface KiroExecutionNativeCreateOptions {
  readonly args?: string[];
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly requestPermission: (
    request: ACPRequestPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<ACPRequestPermissionResponse>;
  readonly version: string;
}

/**
 * Options for configuring KiroExecutionBackend.
 */
export interface KiroExecutionBackendOptions {
  readonly nativeFactory?: KiroExecutionNativeFactory;
}

/**
 * Kiro execution backend.
 *
 * Creates execution sessions that communicate with kiro-cli via the
 * Agent Client Protocol (ACP) over stdio. Each session manages one
 * native conversation lifecycle.
 */
export class KiroExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = KIRO_PROVIDER_ID;
  private readonly nativeFactory: KiroExecutionNativeFactory | undefined;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly options: KiroExecutionBackendOptions = {},
  ) {
    this.nativeFactory = options.nativeFactory;
  }

  createSession(config: ProviderSessionConfig): KiroExecutionSession {
    return new KiroExecutionSession(this.host, config, {
      nativeFactory: this.nativeFactory,
    });
  }
}
