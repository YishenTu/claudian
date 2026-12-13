import type {
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderExecutionSessionLease,
  ProviderExplicitInstructionPurpose,
  ProviderToolPolicy,
} from '../execution';
import type { AuxiliaryExecutionContext } from './AuxiliaryExecutionContext';
import { TextResponseCollector } from './TextResponseCollector';

export interface AuxiliaryRequest {
  readonly model?: string;
  readonly reasoning?: string | null;
  readonly prompt: string;
  readonly systemPrompt: string;
}

type AuxiliarySession =
  | { phase: 'idle' | 'starting' | 'cancelled' | 'invalidated' }
  | {
      phase: 'bound';
      lease: ProviderExecutionSessionLease;
      unsubscribe: () => void;
      active?: { run: ProviderExecutionRun; abortController: AbortController };
    };

export class AuxiliarySessionController {
  private session: AuxiliarySession = { phase: 'idle' };
  // A restart or cancellation may supersede a previous startup while both still owe the same release.
  private releasePromise: Promise<void> | null = null;

  constructor(
    private readonly context: AuxiliaryExecutionContext,
    private readonly owner: ProviderExplicitInstructionPurpose,
    private readonly toolPolicy: ProviderToolPolicy,
    private readonly collector = new TextResponseCollector(),
  ) {}

  get hasSession(): boolean {
    return this.session.phase === 'bound';
  }

  get requiresReset(): boolean {
    return this.session.phase === 'invalidated';
  }

  async startRoot(): Promise<void> {
    const starting: AuxiliarySession = { phase: 'starting' };
    const previous = this.session;
    this.session = starting;
    try {
      await this.#release(previous);
    } catch (error) {
      if (this.session === starting) this.session = { phase: 'idle' };
      throw error;
    }
    if (this.session !== starting) throw new Error('Cancelled');
    this.session = { phase: 'idle' };
    const lease = this.context.lifecycleRegistry.acquire(
      this.context.backend,
      {
        interactionPort: this.context.interactionPort,
        lifecycle: 'ephemeral',
        nativePersistence: this.context.nativePersistence,
        workingDirectory: this.context.workingDirectory,
      },
      this.owner,
    );
    const unsubscribe = lease.onInvalidated(() => {
      const current = this.session;
      if (current.phase !== 'bound' || current.lease !== lease) return;
      this.session = { phase: 'invalidated' };
      this.#stopRun(current);
    });
    this.session = { phase: 'bound', lease, unsubscribe };
  }

  async execute(request: AuxiliaryRequest): Promise<string> {
    const current = this.session;
    if (current.phase !== 'bound') {
      throw new Error(
        current.phase === 'cancelled' || current.phase === 'invalidated'
          ? 'Cancelled'
          : 'Auxiliary execution session is unavailable.',
      );
    }
    const abortController = new AbortController();
    const executionRequest: ProviderExecutionRequest = {
      configuration: {
        ...(request.reasoning !== undefined ? { reasoning: request.reasoning } : {}),
        ...(request.model ? { model: request.model } : {}),
        systemInstructions: {
          instructions: request.systemPrompt,
          kind: 'explicit',
          purpose: this.owner,
        },
      },
      input: [{ text: request.prompt, type: 'text' }],
      signal: abortController.signal,
      toolPolicy: this.toolPolicy,
    };
    const run = current.lease.session.execute(executionRequest);
    const active = { abortController, run };
    current.active = active;
    try {
      return await this.collector.collect(run);
    } finally {
      if (current.active === active) current.active = undefined;
    }
  }

  cancel(): void {
    const release = this.dispose();
    // Observe fire-and-forget cleanup without replacing the promise awaited by
    // startRoot() or dispose(), which must still surface lifecycle failures.
    void release.catch(() => undefined);
  }

  reset(): void {
    if (this.session.phase === 'invalidated') this.session = { phase: 'idle' };
    this.cancel();
  }

  dispose(): Promise<void> {
    const previous = this.session;
    if (previous.phase !== 'invalidated') this.session = { phase: 'cancelled' };
    this.#stopRun(previous);
    return this.#release(previous);
  }

  #stopRun(session: AuxiliarySession): void {
    if (session.phase !== 'bound') return;
    session.active?.abortController.abort();
    session.active?.run.cancel();
  }

  #release(session: AuxiliarySession): Promise<void> {
    if (this.releasePromise) return this.releasePromise;
    if (session.phase !== 'bound') return Promise.resolve();
    session.unsubscribe();
    const { lease } = session;
    const release = lease.release().finally(() => {
      if (this.releasePromise === release) {
        this.releasePromise = null;
      }
    });
    this.releasePromise = release;
    return release;
  }
}
