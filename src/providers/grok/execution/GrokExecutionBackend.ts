import type {
  ACPLoadSessionRequest,
  ACPLoadSessionResponse,
  ACPNewSessionRequest,
  ACPNewSessionResponse,
  ACPPromptRequest,
  ACPPromptResponse,
  ACPRequestPermissionRequest,
  ACPRequestPermissionResponse,
  ACPSessionModelState,
  ACPSessionNotification,
  ACPSetSessionModelRequest,
  ACPSetSessionModelResponse,
  ACPSetSessionModeRequest,
} from '@/providers/acp';

import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { SlashCommand } from '../../../core/types';
import { loadGrokPromptIndexAfterAssistant } from '../history/GrokHistoryStore';
import type { GrokModelCatalogCoordinator } from '../runtime/GrokModelCatalogCoordinator';
import { GrokExecutionNativeConnectionImpl } from './GrokExecutionNativeConnection';
import { GrokExecutionSession } from './GrokExecutionSession';

export interface GrokExecutionNativeConnection {
  cancel(sessionId: string): void;
  /** Cancels a running subagent; Grok reports `subagent_finished` as cancelled. */
  cancelSubagent?(sessionId: string, subagentId: string): Promise<void>;
  flush?(): Promise<void>;
  fork?(request: {
    newCwd: string;
    newModelId?: string;
    sourceCwd: string;
    sourceSessionId: string;
    targetPromptIndex: number;
  }): Promise<{
    newCwd: string;
    newSessionId: string;
    parentSessionId: string;
  }>;
  initialize(): Promise<void>;
  isAlive?(): boolean;
  interject?(request: {
    content: ACPPromptRequest['prompt'];
    interjectionId: string;
    sessionId: string;
    text: string;
  }, signal?: AbortSignal): Promise<void>;
  loadSession(request: ACPLoadSessionRequest): Promise<ACPLoadSessionResponse>;
  listCommands(cwd: string, signal?: AbortSignal): Promise<SlashCommand[]>;
  newSession(request: ACPNewSessionRequest): Promise<ACPNewSessionResponse>;
  onNotification(
    listener: (
      notification: ACPSessionNotification,
      source: 'extension' | 'standard',
    ) => void,
  ): () => void;
  onInterjection?(listener: (notification: {
    sessionId: string;
    interjectionId?: string;
  }) => void): () => void;
  onModeChanged?(listener: (mode: 'normal' | 'yolo') => void): () => void;
  onClose?(listener: (error?: Error) => void): () => void;
  onModelsChanged?(listener: (models: ACPSessionModelState) => void): () => void;
  prompt(request: ACPPromptRequest): Promise<ACPPromptResponse>;
  /** Kills a background shell or monitor; Grok wakes into its own turn to report it. */
  stopTask?(sessionId: string, taskId: string): Promise<void>;
  /** Drops a prompt Grok has queued and not started; Grok answers it as cancelled. */
  removeQueuedPrompt?(sessionId: string, promptId: string): void;
  rewind?(request: {
    force: boolean;
    mode: 'all' | 'conversation_only' | 'files_only';
    sessionId: string;
    targetPromptIndex: number;
  }): Promise<{
    cleanFiles: string[];
    conflicts: Array<{ conflictType: string; path: string }>;
    error: string | null;
    revertedFiles: string[];
    success: boolean;
  }>;
  setMode(request: ACPSetSessionModeRequest): Promise<unknown>;
  setModel(request: ACPSetSessionModelRequest): Promise<ACPSetSessionModelResponse>;
  shutdown(): Promise<void>;
}

export interface GrokExecutionNativeCreateOptions {
  readonly args?: string[];
  readonly windowsVerbatimArguments?: boolean;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly requestPermission: (
    request: ACPRequestPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<ACPRequestPermissionResponse>;
  readonly requestExtension: (
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly version: string;
}

export interface GrokExecutionNativeFactory {
  create(options: GrokExecutionNativeCreateOptions): GrokExecutionNativeConnection;
}

export interface GrokExecutionBackendOptions {
  readonly modelCatalogCoordinator?: Pick<GrokModelCatalogCoordinator, 'mergeLiveModels'>;
  readonly nativeFactory?: GrokExecutionNativeFactory;
  readonly resolvePromptIndex?: (
    sessionDirectory: string,
    providerSessionId: string,
    assistantMessageId: string,
  ) => Promise<number | null>;
}

export class GrokExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'grok' as const;
  private readonly nativeFactory: GrokExecutionNativeFactory;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly options: GrokExecutionBackendOptions = {},
  ) {
    this.nativeFactory = options.nativeFactory ?? {
      create: nativeOptions => new GrokExecutionNativeConnectionImpl(nativeOptions),
    };
  }

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new GrokExecutionSession(this.host, config, {
      modelCatalogCoordinator: this.options.modelCatalogCoordinator,
      nativeFactory: this.nativeFactory,
      resolvePromptIndex: this.options.resolvePromptIndex
        ?? ((directory, providerSessionId, assistantId) => loadGrokPromptIndexAfterAssistant(
          directory,
          providerSessionId,
          assistantId,
        )),
    });
  }
}
