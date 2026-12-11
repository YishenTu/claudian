import { OwnedProbeRegistry } from '@/core/providers/metadata/OwnedProbeRegistry';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { t } from '@/i18n/i18n';

import { ANTIGRAVITY_ACP_ARGS, AntigravityNativeConnection } from '../execution/AntigravityNativeConnection';
import { resolveAntigravityLaunchSpec } from '../runtime/AntigravityExecutionContext';

const ABORT_MESSAGE = 'Antigravity fork aborted';
const DISPOSED_MESSAGE = 'Antigravity fork is unavailable.';
const FORK_TIMEOUT_MS = 30_000;

/**
 * Forks a native session in a short-lived `agy acp` process, which reads the source as agy last stored it, even while
 * another process runs a turn in it. The child outlives this process.
 */
export class AntigravitySessionForker {
  private disposeFlight: Promise<void> | null = null;
  private readonly forks = new OwnedProbeRegistry<AntigravityNativeConnection>({
    abortMessage: ABORT_MESSAGE,
    dispose: native => native.shutdown(),
    unavailableError: () => new Error(DISPOSED_MESSAGE),
  });
  private readonly transitionFence = new ProviderTransitionFence({ abortMessage: ABORT_MESSAGE });

  constructor(private readonly host: ProviderRuntimeHost) {}

  /** Forks after the turn containing `step` (`step-<index>`), up to its next prompt (agy 1.5.28). */
  async fork(sourceSessionId: string, step: string): Promise<string> {
    const signal = AbortSignal.timeout(FORK_TIMEOUT_MS);
    if (this.transitionFence.isUnavailable() && !await this.transitionFence.waitUntilAvailable(signal)) {
      throw new Error(DISPOSED_MESSAGE);
    }
    return this.forks.run({
      create: async ownedSignal => {
        const launch = await resolveAntigravityLaunchSpec(this.host, ANTIGRAVITY_ACP_ARGS);
        ownedSignal.throwIfAborted();
        return new AntigravityNativeConnection({
          launch,
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
          version: this.host.clientVersion ?? '0.0.0',
        });
      },
      query: async native => {
        const initialized = await native.initialize();
        if (!initialized.agentCapabilities?.sessionCapabilities?.fork) {
          throw new Error(t('chat.fork.errorCLIOutdated', { cli: 'agy' }));
        }
        const child = await native.forkSession({
          _meta: { jetbrains: { air: { fork: { messageId: step } } } },
          cwd: native.launch.targetCwd,
          mcpServers: [],
          sessionId: sourceSessionId,
        });
        if (!child.sessionId?.trim() || child.sessionId === sourceSessionId) {
          throw new Error(t('chat.fork.errorInvalidFork'));
        }
        return child.sessionId;
      },
    }, signal);
  }

  beginEnvironmentTransition(): void {
    this.transitionFence.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitionFence.endTransition();
  }

  quiesceForEnvironmentChange(): Promise<void> {
    return this.forks.quiesce();
  }

  dispose(): Promise<void> {
    if (this.disposeFlight) return this.disposeFlight;
    this.transitionFence.dispose();
    this.disposeFlight = this.forks.dispose();
    return this.disposeFlight;
  }
}
