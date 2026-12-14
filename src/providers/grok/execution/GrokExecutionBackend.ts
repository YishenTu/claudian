import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { loadGrokPromptIndexAfterAssistant } from '../history/GrokHistoryStore';
import type { GrokCLIBuildDetector } from '../runtime/GrokCLIBuildDetector';
import type { GrokModelCatalogCoordinator } from '../runtime/GrokModelCatalogCoordinator';
import { defaultGrokNativeFactory, type GrokExecutionNativeFactory } from './GrokExecutionNativeConnection';
import { GrokExecutionSession } from './GrokExecutionSession';
import type { GrokSessionLeases } from './GrokSessionLeases';

export type {
  GrokExecutionNativeConnection,
  GrokExecutionNativeCreateOptions,
  GrokExecutionNativeFactory,
} from './GrokExecutionNativeConnection';

export interface GrokExecutionBackendOptions {
  readonly modelCatalogCoordinator?: Pick<GrokModelCatalogCoordinator, 'mergeLiveModels'>;
  readonly nativeFactory?: GrokExecutionNativeFactory;
  readonly sessionLeases?: GrokSessionLeases;
  /** Which build the configured CLI is. */
  readonly cliBuild: Pick<GrokCLIBuildDetector, 'detect'>;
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
    private readonly options: GrokExecutionBackendOptions,
  ) {
    this.nativeFactory = options.nativeFactory ?? defaultGrokNativeFactory;
  }

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new GrokExecutionSession(this.host, config, {
      modelCatalogCoordinator: this.options.modelCatalogCoordinator,
      nativeFactory: this.nativeFactory,
      sessionLeases: this.options.sessionLeases,
      cliBuild: this.options.cliBuild,
      resolvePromptIndex: this.options.resolvePromptIndex
        ?? ((directory, providerSessionId, assistantId) => loadGrokPromptIndexAfterAssistant(
          directory,
          providerSessionId,
          assistantId,
        )),
    });
  }
}
