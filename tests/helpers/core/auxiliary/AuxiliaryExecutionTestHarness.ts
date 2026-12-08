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
  ProviderSessionStatus,
} from '@/core/execution';

export class FakeAuxiliarySession implements ProviderExecutionSession {
  readonly providerId = 'claude' as const;
  readonly sessionInstanceId = randomUUID();
  readonly requests: ProviderExecutionRequest[] = [];
  cancelCalls = 0;
  disposeCalls = 0;
  private active: FakeExecutionRun | null = null;
  private status: ProviderSessionStatus = 'idle';

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.active) throw new Error('active');
    this.requests.push(request);
    this.status = 'executing';
    const run = new FakeExecutionRun(this.sessionInstanceId, () => this.cancel());
    this.active = run;
    return run;
  }

  emitText(text: string): void {
    this.active?.emit({ text, type: 'text_delta' });
  }

  complete(): void {
    this.status = 'idle';
    this.active?.finish({ reason: 'completed', type: 'turn_completed' });
    this.active = null;
  }

  fail(message: string, category: ProviderExecutionErrorCategory = 'provider'): void {
    this.status = 'invalidated';
    this.active?.finish({
      category,
      message,
      recoverable: true,
      type: 'execution_error',
    });
    this.active = null;
  }

  cancel(): void {
    this.cancelCalls += 1;
    this.status = 'idle';
    this.active?.finish({ reason: 'Cancelled', type: 'cancelled' });
    this.active = null;
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.status === 'invalidated'
      ? {
        invalidation: { reason: 'provider-error', recoverable: true },
        providerId: this.providerId,
        revision: 1,
        status: 'invalidated',
      }
      : {
        providerId: this.providerId,
        revision: 1,
        status: this.status,
      };
  }


  onEvent(_listener: (event: ProviderSessionEvent) => void): () => void {
    return () => undefined;
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.cancel();
    this.status = 'disposed';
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
