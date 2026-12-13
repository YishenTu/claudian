import { OwnedProbeRegistry } from '@/core/providers/metadata/OwnedProbeRegistry';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { SlashCommand } from '@/core/types';
import { type ACPSessionNotification, normalizeACPAvailableCommands } from '@/providers/acp';

import { ANTIGRAVITY_ACP_ARGS, AntigravityNativeConnection } from '../execution/AntigravityNativeConnection';
import { resolveAntigravityLaunchSpec } from '../runtime/AntigravityExecutionContext';

const ABORT_MESSAGE = 'Antigravity metadata probe aborted';
const DISPOSED_MESSAGE = 'Antigravity metadata probe is disposed.';
/** agy publishes commands in a notification shortly after `session/new` returns. */
const COMMANDS_WAIT_MS = 3_000;

/**
 * Reads commands from a prompt-less session that is closed at once. agy does not
 * list such sessions, so discovery leaves no visible conversation behind.
 */
export class AntigravityMetadataProbe {
  private inFlight: Promise<SlashCommand[]> | null = null;
  private readonly probes = new OwnedProbeRegistry<AntigravityNativeConnection>({
    abortMessage: ABORT_MESSAGE,
    dispose: native => native.shutdown(),
    unavailableError: () => new Error(DISPOSED_MESSAGE),
  });
  private readonly transitionFence = new ProviderTransitionFence({ abortMessage: ABORT_MESSAGE });

  constructor(private readonly host: ProviderRuntimeHost) {}

  /** Concurrent callers share one probe. */
  async load(signal?: AbortSignal): Promise<SlashCommand[]> {
    if (this.transitionFence.isUnavailable()) {
      const available = await this.transitionFence.waitUntilAvailable(signal);
      if (!available) throw new Error(DISPOSED_MESSAGE);
    }
    if (signal?.aborted) throw new Error(ABORT_MESSAGE);
    if (!this.inFlight) {
      const flight = this.#probe();
      this.inFlight = flight;
      const clear = () => { if (this.inFlight === flight) this.inFlight = null; };
      flight.then(clear, clear);
    }
    const flight = this.inFlight;
    if (!signal) return flight;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error(ABORT_MESSAGE));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([flight, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort!);
    }
  }

  #probe(): Promise<SlashCommand[]> {
    return this.probes.run({
      create: async (ownedSignal) => {
        const launch = await resolveAntigravityLaunchSpec(this.host, ANTIGRAVITY_ACP_ARGS);
        ownedSignal.throwIfAborted();
        return new AntigravityNativeConnection({
          launch,
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
          version: this.host.clientVersion ?? '0.0.0',
        });
      },
      initialize: async native => { await native.initialize(); },
      query: async (native, ownedSignal) => {
        let resolveCommands!: (commands: SlashCommand[]) => void;
        const commandsReceived = new Promise<SlashCommand[]>(resolve => { resolveCommands = resolve; });
        let sessionId: string | null = null;
        const pending: ACPSessionNotification[] = [];
        const accept = (notification: ACPSessionNotification) => {
          if (notification.update.sessionUpdate === 'available_commands_update' && notification.sessionId === sessionId) {
            resolveCommands(normalizeACPAvailableCommands(notification.update.availableCommands));
          }
        };
        const unsubscribe = native.onNotification(notification => {
          if (sessionId) accept(notification);
          else pending.push(notification);
        });
        try {
          const response = await native.newSession({ cwd: native.launch.targetCwd, mcpServers: [] });
          ownedSignal.throwIfAborted();
          sessionId = response.sessionId;
          pending.splice(0).forEach(accept);
          // A retired transport cannot send a notification. Only the shared probe can end this wait early.
          const stopWaiting = () => resolveCommands([]);
          const timer = window.setTimeout(stopWaiting, COMMANDS_WAIT_MS);
          ownedSignal.addEventListener('abort', stopWaiting, { once: true });
          const commands = await commandsReceived.finally(() => {
            ownedSignal.removeEventListener('abort', stopWaiting);
            window.clearTimeout(timer);
          });
          ownedSignal.throwIfAborted();
          await native.closeSession(response.sessionId).catch(() => undefined);
          return commands;
        } finally {
          unsubscribe();
        }
      },
    });
  }

  beginEnvironmentTransition(): void {
    this.transitionFence.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitionFence.endTransition();
  }

  quiesceForEnvironmentChange(): Promise<void> {
    return this.probes.quiesce();
  }

  dispose(): Promise<void> {
    this.transitionFence.dispose();
    return this.probes.dispose();
  }
}
