import { OwnedProbeRegistry } from '@/core/providers/metadata/OwnedProbeRegistry';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { SlashCommand } from '@/core/types';
import { type ACPSessionNotification, normalizeACPAvailableCommands } from '@/providers/acp';

import { ROVO_ACP_ARGS, RovoNativeConnection } from '../execution/RovoNativeConnection';
import { readRovoSessionModels, type RovoModel } from '../models';
import { resolveRovoLaunchSpec } from '../runtime/RovoExecutionContext';

const ABORT_MESSAGE = 'Rovo metadata probe aborted';
const DISPOSED_MESSAGE = 'Rovo metadata probe is disposed.';
/** Rovo publishes available commands shortly after `session/new` returns. */
const COMMANDS_WAIT_MS = 2_000;

export interface RovoMetadataProbeResult {
  readonly commands: SlashCommand[];
  readonly defaultModelId: string | null;
  readonly models: RovoModel[];
}

/**
 * Discovers Rovo's available models and slash commands via a single short-lived
 * `rovo acp` handshake (`initialize` + `session/new`).
 */
export class RovoMetadataProbe {
  private disposeFlight: Promise<void> | null = null;
  private inFlight: Promise<RovoMetadataProbeResult> | null = null;
  private readonly probes = new OwnedProbeRegistry<RovoNativeConnection>({
    abortMessage: ABORT_MESSAGE,
    dispose: native => native.shutdown(),
    unavailableError: () => new Error(DISPOSED_MESSAGE),
  });
  private readonly transitionFence = new ProviderTransitionFence({ abortMessage: ABORT_MESSAGE });

  constructor(private readonly host: ProviderRuntimeHost) {}

  /** Concurrent callers share one probe. */
  async loadMetadata(signal?: AbortSignal): Promise<RovoMetadataProbeResult> {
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

  async loadCommands(signal?: AbortSignal): Promise<SlashCommand[]> {
    const metadata = await this.loadMetadata(signal);
    return metadata.commands;
  }

  #probe(): Promise<RovoMetadataProbeResult> {
    return this.probes.run({
      create: async (ownedSignal) => {
        const launch = await resolveRovoLaunchSpec(this.host, ROVO_ACP_ARGS);
        ownedSignal.throwIfAborted();
        return new RovoNativeConnection({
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
          sessionId = response.sessionId;
          pending.splice(0).forEach(accept);
          const { currentModelId, models } = readRovoSessionModels(response.models);
          let timer: number | undefined;
          const commands = await Promise.race([
            commandsReceived,
            new Promise<SlashCommand[]>(resolve => { timer = window.setTimeout(() => resolve([]), COMMANDS_WAIT_MS); }),
          ]).finally(() => window.clearTimeout(timer));
          ownedSignal.throwIfAborted();
          return { commands, defaultModelId: currentModelId, models };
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
    if (this.disposeFlight) return this.disposeFlight;
    this.transitionFence.dispose();
    this.disposeFlight = this.probes.dispose();
    return this.disposeFlight;
  }
}
