import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import {
  RovoExecutionSession,
  type RovoExecutionSessionOptions,
} from './RovoExecutionSession';

export class RovoExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'rovo' as const;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly options: RovoExecutionSessionOptions = {},
  ) {}

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new RovoExecutionSession(this.host, config, this.options);
  }
}
