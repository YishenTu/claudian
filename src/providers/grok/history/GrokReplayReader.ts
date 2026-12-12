import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';
import type { ACPLoadSessionResponse, ACPSessionNotification } from '@/providers/acp';

import type { GrokExecutionNativeConnection, GrokExecutionNativeFactory } from '../execution/GrokExecutionBackend';
import { GrokExecutionNativeConnectionImpl } from '../execution/GrokExecutionNativeConnection';
import type { GrokSessionLeases } from '../execution/GrokSessionLeases';
import { resolveGrokExecutionContext } from '../runtime/GrokExecutionContext';

const DEFAULT_NATIVE_FACTORY: GrokExecutionNativeFactory = {
  create: options => new GrokExecutionNativeConnectionImpl(options),
};

/** A warm process loads a session in tens of milliseconds; starting one takes seconds. */
const DEFAULT_IDLE_MS = 120_000;
const DISPOSED_REASON = 'Grok Build history reader is disposed.';

export type GrokReplayRead =
  | {
    readonly kind: 'history';
    /** False when Grok replayed less than the whole session. */
    readonly complete: boolean;
    readonly replay: readonly ACPSessionNotification[];
  }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable'; readonly reason: string };

interface ReaderProcess {
  readonly cwd: string;
  /** Replays being collected, by session id. */
  readonly collectors: Map<string, ACPSessionNotification[]>;
  readonly key: string;
  readonly native: GrokExecutionNativeConnection;
  state:
    | { phase: 'starting'; ready: Promise<void> }
    | { phase: 'reading'; count: number }
    | { phase: 'idle'; timer: number }
    | { phase: 'retiring'; completion: Promise<void> };
  unsubscribe(): void;
}

/**
 * Reads Grok Build unified history, which only `session/load` replays: one Grok process, started on demand
 * with the chat's launch, loads each requested session, collects its replay and closes it again at once, so
 * the chat can load it next. The process exits after a while without reads, and on environment changes.
 */
export class GrokReplayReader {
  #current: ReaderProcess | null = null;
  /** One read per session at a time: a second load of an open session would replay into the same collector. */
  readonly #sessionReads = new Map<string, Promise<GrokReplayRead>>();
  readonly #transitionFence = new ProviderTransitionFence({ abortMessage: DISPOSED_REASON });

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly options: {
      readonly idleMs?: number;
      readonly nativeFactory?: GrokExecutionNativeFactory;
      /** The chat sessions whose idle processes may hold a session this reader loads. */
      readonly sessionLeases?: GrokSessionLeases;
    } = {},
  ) {}

  async read(sessionId: string): Promise<GrokReplayRead> {
    if (this.#transitionFence.isUnavailable() && !await this.#transitionFence.waitUntilAvailable()) {
      return { kind: 'unavailable', reason: DISPOSED_REASON };
    }
    const previous = this.#sessionReads.get(sessionId);
    const read = (previous ?? Promise.resolve()).then(() => this.#read(sessionId));
    this.#sessionReads.set(sessionId, read);
    try {
      return await read;
    } finally {
      if (this.#sessionReads.get(sessionId) === read) this.#sessionReads.delete(sessionId);
    }
  }

  beginEnvironmentTransition(): void {
    this.#transitionFence.beginTransition();
    void this.#retire(this.#current);
  }

  /** Resolves once the process started under the previous environment has exited. */
  quiesceForEnvironmentChange(): Promise<void> {
    return this.#retire(this.#current);
  }

  endEnvironmentTransition(): void {
    this.#transitionFence.endTransition();
  }

  dispose(): Promise<void> {
    this.#transitionFence.dispose();
    return this.#retire(this.#current);
  }

  async #read(sessionId: string): Promise<GrokReplayRead> {
    let reader: ReaderProcess;
    try {
      reader = await this.#acquire();
    } catch (error) {
      return { kind: 'unavailable', reason: describe(error) };
    }
    if (reader !== this.#current || reader.state.phase === 'retiring') {
      return { kind: 'unavailable', reason: DISPOSED_REASON };
    }
    if (reader.state.phase === 'idle') window.clearTimeout(reader.state.timer);
    if (reader.state.phase === 'reading') reader.state.count++;
    else reader.state = { phase: 'reading', count: 1 };
    const replay: ACPSessionNotification[] = [];
    reader.collectors.set(sessionId, replay);
    try {
      if (!reader.native.loadSessionHistory) return { kind: 'unavailable', reason: 'Grok Build cannot load history.' };
      let response: ACPLoadSessionResponse;
      try {
        response = await reader.native.loadSessionHistory({ cwd: reader.cwd, mcpServers: [], sessionId });
      } catch (error) {
        // The chat's own idle process may hold the session; it lets it go, and the load is retried once.
        if (readErrorCode(error) !== 'held_by_other_process' || !await this.options.sessionLeases?.release(sessionId)) throw error;
        replay.length = 0;
        response = await reader.native.loadSessionHistory({ cwd: reader.cwd, mcpServers: [], sessionId });
      }
      return { complete: isGrokReplayComplete(response), kind: 'history', replay };
    } catch (error) {
      return classifyLoadError(error);
    } finally {
      reader.collectors.delete(sessionId);
      // Grok leases a loaded session to this process until it closes it.
      await reader.native.closeSession?.(sessionId).catch(() => undefined);
      this.#releaseRead(reader);
    }
  }

  #releaseRead(reader: ReaderProcess): void {
    if (this.#current !== reader || reader.state.phase !== 'reading' || --reader.state.count !== 0) return;
    const timer = window.setTimeout(() => { void this.#retire(reader); }, this.options.idleMs ?? DEFAULT_IDLE_MS);
    reader.state = { phase: 'idle', timer };
  }

  async #acquire(): Promise<ReaderProcess> {
    if (this.#transitionFence.isUnavailable() && !await this.#transitionFence.waitUntilAvailable()) {
      throw new Error(DISPOSED_REASON);
    }
    const context = await resolveGrokExecutionContext(this.host);
    const launch = buildTargetLaunchSpec({ ...context, args: ['agent', '--no-leader', 'stdio'] });
    const key = JSON.stringify([launch.command, launch.args, launch.env, launch.spawnCwd, launch.targetCwd]);
    const current = this.#current;
    if (current) {
      if (current.state.phase === 'retiring' || current.key !== key || current.native.isAlive?.() === false) {
        await this.#retire(current);
        return this.#acquire();
      }
      if (current.state.phase === 'starting') await current.state.ready;
      return current;
    }
    if (this.#transitionFence.isUnavailable()) throw new Error(DISPOSED_REASON);
    const native = (this.options.nativeFactory ?? DEFAULT_NATIVE_FACTORY).create({
      ...launch,
      cwd: launch.spawnCwd,
      // A replay asks nothing; the reader starts no turn that could.
      requestExtension: async () => null,
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      version: this.host.clientVersion ?? '0.0.0',
    });
    const collectors = new Map<string, ACPSessionNotification[]>();
    const unsubscribeNotifications = native.onNotification(notification => {
      const meta = notification._meta as { isReplay?: unknown } | null | undefined;
      if (meta?.isReplay === true) collectors.get(notification.sessionId)?.push(notification);
    });
    const ready = native.initialize();
    const reader: ReaderProcess = {
      collectors,
      cwd: launch.targetCwd,
      key,
      native,
      state: { phase: 'starting', ready },
      unsubscribe: () => {
        unsubscribeNotifications();
        unsubscribeClose();
      },
    };
    const unsubscribeClose = native.onClose?.(() => {
      if (this.#current === reader) this.#current = null;
    }) ?? (() => undefined);
    this.#current = reader;
    try {
      await ready;
    } catch (error) {
      await this.#retire(reader);
      throw error;
    }
    return reader;
  }

  #retire(reader: ReaderProcess | null): Promise<void> {
    if (!reader) return Promise.resolve();
    if (reader.state.phase === 'retiring') return reader.state.completion;
    if (reader.state.phase === 'idle') window.clearTimeout(reader.state.timer);
    reader.unsubscribe();
    // Idle expiry, a launch change, and workspace shutdown join the same native exit.
    const completion = reader.native.shutdown().catch(() => undefined).finally(() => {
      if (this.#current === reader) this.#current = null;
    });
    reader.state = { phase: 'retiring', completion };
    return completion;
  }
}

/** Whether a load replayed the whole session, as its answer reports. */
export function isGrokReplayComplete(response: ACPLoadSessionResponse): boolean {
  const quality = response._meta?.['x.ai/resumeQuality'];
  return Boolean(quality && typeof quality === 'object' && (quality as { replay_disposition?: unknown }).replay_disposition === 'full');
}

/** Grok reports a session it does not have as `FS_NOT_FOUND`; any other refusal leaves it in place. */
function classifyLoadError(error: unknown): GrokReplayRead {
  if (readErrorCode(error) === 'FS_NOT_FOUND') return { kind: 'missing' };
  return { kind: 'unavailable', reason: describe(error) };
}

function readErrorCode(error: unknown): unknown {
  return error instanceof JSONRPCErrorResponse && error.data && typeof error.data === 'object'
    ? (error.data as { code?: unknown }).code
    : undefined;
}

function describe(error: unknown): string {
  if (error instanceof JSONRPCErrorResponse && error.data && typeof error.data === 'object') {
    const message = (error.data as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
