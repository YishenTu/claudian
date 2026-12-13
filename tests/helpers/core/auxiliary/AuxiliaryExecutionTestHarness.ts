import { randomUUID } from 'node:crypto';

import { FakeExecutionRun } from '@test/helpers/core/FakeExecutionRun';

import type {
  ProviderExecutionBackend,
  ProviderExecutionErrorCategory,
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderExecutionSession,
  ProviderSessionConfig,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
} from '@/core/execution';

export class FakeAuxiliarySession implements ProviderExecutionSession {
  readonly providerId = 'claude' as const;
  readonly sessionInstanceId = randomUUID();
  readonly requests: ProviderExecutionRequest[] = [];
  cancelCalls = 0;
  disposeCalls = 0;
  private state:
    | { status: 'idle' | 'invalidated' | 'disposed' }
    | { status: 'executing'; run: FakeExecutionRun } = { status: 'idle' };

  private get active(): FakeExecutionRun | null {
    return this.state.status === 'executing' ? this.state.run : null;
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.active) throw new Error('active');
    this.requests.push(request);
    const run = new FakeExecutionRun(this.sessionInstanceId, () => this.cancel());
    this.state = { status: 'executing', run };
    return run;
  }

  emitText(text: string): void {
    this.active?.emit({ text, type: 'text_delta' });
  }

  complete(): void {
    this.active?.finish({ reason: 'completed', type: 'turn_completed' });
    this.state = { status: 'idle' };
  }

  fail(message: string, category: ProviderExecutionErrorCategory = 'provider'): void {
    this.active?.finish({
      category,
      message,
      recoverable: true,
      type: 'execution_error',
    });
    this.state = { status: 'invalidated' };
  }

  cancel(): void {
    this.cancelCalls += 1;
    this.active?.finish({ reason: 'Cancelled', type: 'cancelled' });
    this.state = { status: 'idle' };
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.status === 'invalidated'
      ? {
        invalidation: { reason: 'provider-error', recoverable: true },
        providerId: this.providerId,
        revision: 1,
        status: 'invalidated',
      }
      : {
        providerId: this.providerId,
        revision: 1,
        status: this.state.status,
      };
  }


  onEvent(_listener: (event: ProviderSessionEvent) => void): () => void {
    return () => undefined;
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.cancel();
    this.state = { status: 'disposed' };
  }
}

export class FakeAuxiliaryBackend implements ProviderExecutionBackend {
  readonly providerId = 'claude' as const;
  readonly sessions: FakeAuxiliarySession[] = [];
  readonly configs: ProviderSessionConfig[] = [];

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    this.configs.push(config);
    const session = new FakeAuxiliarySession();
    this.sessions.push(session);
    return session;
  }
}

export async function waitFor(
  predicate: () => boolean,
  message = 'auxiliary execution condition',
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${message}`);
}
