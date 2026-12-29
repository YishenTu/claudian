import { randomUUID } from 'node:crypto';

import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import { invokeSessionTool, type SessionToolInvocation } from '@/core/session-tools/invokeSessionTool';
import type { SessionToolEndpoint, SessionToolRoute } from '@/core/session-tools/SessionToolEndpoint';
import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { createWSLSessionToolRelay } from '@/core/session-tools/WSLSessionToolRelay';
import { toAbortError } from '@/utils/abort';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { isRecord } from '@/utils/plainData';

import { AUX_AGENT_IDS } from '../runtime/OpencodeExecutionAgents';
import { opencodeEnvironment,OpencodeTargetEnvironment, opencodeTargetPath } from '../runtime/OpencodeExecutionTarget';
import { prepareOpencodeLaunchArtifacts } from '../runtime/OpencodeLaunchArtifacts';
import { resolveOpencodeDatabasePath } from '../runtime/OpencodePaths';
import { verifyOpencodeNativeVersion } from '../runtime/OpencodeVersion';
import { OpencodeHTTPClient, type OpencodeHTTPEvent, pollOpencodeUntil } from './OpencodeHTTPClient';
import { createOpencodeServerConfig, type OpencodeServerConfig } from './OpencodeServerConfig';

type Subscriber = { event: (event: OpencodeHTTPEvent) => void; error: (error: Error) => void; interactive: () => boolean; sessionTools?: (nativeId: string) => SessionToolInvocation | undefined };
interface Server {
  sessionToolRoute?: SessionToolRoute;
  /** The one wait for the session tools is over, whatever its outcome. */
  sessionToolsSettled?: boolean;
  client: OpencodeHTTPClient;
  config: OpencodeServerConfig;
  databasePath: string | null;
  subscribers: Set<Subscriber>;
  forms: Map<string, Subscriber>;
  subscription?: Promise<void>;
  // A config failure can close the actual process before its entry is retired.
  readonly disposal: AsyncDisposal;
}

interface ServerEntry {
  readonly promise: Promise<Server>;
  /** In-memory launches add a unique suffix to the launch key. */
  readonly key: string;
  readonly compatibility: string;
  readonly launchKey: string;
  retainWhenIdle: boolean;
  consumers: number;
  state: { phase: 'admitting' | 'draining' } | { phase: 'closing'; completion: Promise<void> };
  readonly retirementListeners: Set<() => void>;
  readonly supersessionListeners: Set<() => void>;
}

/** Request metadata in which OpenCode names the session, or subagent child, making an MCP call. */
const CALLER_SESSION_META = 'ai.opencode/sessionID';
const SESSION_TOOLS_WAIT_MS = 10_000;

async function describeSessionToolServer(route: SessionToolRoute, cwd: string, environment: NodeJS.ProcessEnv, target?: ExecutionTarget): Promise<Record<string, unknown>> {
  // Code Mode would hide the tools behind its own search.
  if (target?.method !== 'wsl') return { type: 'remote', url: route.url, headers: { ...route.headers }, oauth: false, codemode: false };
  // Linux cannot reach the host loopback under WSL's default NAT.
  const { command, args, env } = await createWSLSessionToolRelay({ target, hostCwd: cwd, env: opencodeEnvironment(environment), route, mode: 'mcp' });
  return { type: 'local', command: [command, ...args], environment: env, codemode: false };
}

/** Provider-owned native processes. Persistent consumers share by environment and database. */
export class OpencodeServerService {
  readonly targetEnvironment = new OpencodeTargetEnvironment();
  // An old server can still be draining while a new one admits work for the same launch.
  private readonly entries = new Set<ServerEntry>();
  private readonly fence = new ProviderTransitionFence();
  private generation = new AbortController();
  private readonly disposal = new AsyncDisposal();
  /** The committed default launch; retained when idle and never evicted as an idle peer. */
  private currentLaunch: { compatibility: string; key: string } | null = null;

  constructor(private readonly sessionToolEndpoint?: SessionToolEndpoint) {}

  private get admitting(): ServerEntry[] {
    return [...this.entries].filter(entry => entry.state.phase === 'admitting');
  }

  /** Retained execution kernels must fence new turns as well as new leases. */
  async waitUntilAvailable(signal?: AbortSignal): Promise<void> {
    do {
      if (!await this.fence.waitUntilAvailable(signal)) throw new Error('OpenCode server service is disposed.');
      // Disposal or a new transition can overtake an already-resolved wait.
    } while (this.fence.isUnavailable());
  }

  acquire(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal, target?: ExecutionTarget): Promise<OpencodeServerLease> {
    return this.borrow(cliPath, cwd, environment, signal, false, target);
  }

  /** Owned native deletion must finish before the transition can reopen normal admission. */
  acquireCleanup(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, target?: ExecutionTarget): Promise<OpencodeServerLease> {
    return this.borrow(cliPath, cwd, environment, undefined, true, target);
  }

  /**
   * Leases the server already up for a launch, or null: never starts, reconnects or retires a
   * process, and never waits out a transition. The launch is resolved only while some server is up.
   */
  async acquireRunning(resolveLaunch: () => Promise<{ cliPath: string; cwd: string; environment: NodeJS.ProcessEnv; target?: ExecutionTarget } | null>): Promise<OpencodeServerLease | null> {
    if (this.disposal.started || this.fence.isUnavailable() || this.admitting.length === 0) return null;
    const generation = this.generation.signal;
    const resolved = await resolveLaunch();
    if (!resolved) return null;
    const { cliPath, cwd, environment, target } = resolved;
    const launch = normalizeLaunch(cliPath, cwd, environment, target);
    const entry = launch.ephemeral ? undefined : this.admitting.find(entry => entry.key === launch.key);
    if (!entry || generation.aborted || this.fence.isUnavailable()) return null;
    entry.consumers += 1;
    try {
      const server = await entry.promise;
      if (!generation.aborted && entry.state.phase === 'admitting' && !server.disposal.started && server.client.isStarted()) return this.lease(entry, server);
    } catch { /* A failed start is not a running server. */ }
    await this.release(entry);
    return null;
  }

  private async borrow(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, signal: AbortSignal | undefined, cleanup: boolean, target?: ExecutionTarget): Promise<OpencodeServerLease> {
    if (this.disposal.started) throw new Error('OpenCode server service is disposed.');
    if (!cleanup) await this.waitUntilAvailable(signal);
    const generation = this.generation.signal;
    const launch = normalizeLaunch(cliPath, cwd, environment, target);
    const { compatibility, ephemeral, normalized } = launch;
    const obsolete = this.currentLaunch !== null && this.currentLaunch.compatibility !== compatibility;
    const key = ephemeral ? JSON.stringify([launch.key, randomUUID()]) : launch.key;
    for (;;) {
      generation.throwIfAborted();
      signal?.throwIfAborted();
      let entry = this.admitting.find(candidate => candidate.key === key);
      if (!entry && (cleanup || obsolete)) {
        entry = [...this.entries].find(candidate => candidate.state.phase === 'draining' && candidate.key === key);
      }
      if (!entry) {
        entry = {
          promise: this.create(cliPath, cwd, normalized, generation, target),
          key,
          compatibility,
          launchKey: launch.key,
          retainWhenIdle: false,
          consumers: 0,
          state: { phase: obsolete ? 'draining' : 'admitting' },
          retirementListeners: new Set(),
          supersessionListeners: new Set(),
        };
        this.entries.add(entry);
        // Observe failure immediately, including while older idle servers retire.
        const pendingEntry = entry;
        void entry.promise.catch(() => { this.entries.delete(pendingEntry); });
      }
      // Pending acquisitions own a reservation too; cancellation cannot close a peer's server.
      entry.consumers += 1;
      if (!ephemeral && !cleanup) entry.retainWhenIdle = true;
      let handedOff = false;
      try {
        if (!cleanup && !obsolete) await Promise.all(this.admitting.flatMap(idle => (
          idle.consumers === 0 && idle.key !== this.currentLaunch?.key ? [this.retire(idle)] : []
        )));
        const server = await entry.promise;
        generation.throwIfAborted();
        signal?.throwIfAborted();
        if (!server.client.isReusable() || server.disposal.started) {
          await this.retire(entry, new Error('OpenCode server is no longer available.'));
          continue;
        }
        const lease = this.lease(entry, server);
        handedOff = true;
        return lease;
      } finally {
        if (!handedOff) await this.release(entry);
      }
    }
  }

  private lease(entry: ServerEntry, server: Server): OpencodeServerLease {
    return new OpencodeServerLease(
      server,
      () => this.release(entry),
      error => this.retire(entry, error),
      (event, listener) => {
        const listeners = event === 'retired' ? entry.retirementListeners : entry.supersessionListeners;
        listeners.add(listener);
        if (event === 'retired' ? entry.state.phase !== 'admitting' : this.isSuperseded(entry)) listener();
        return () => listeners.delete(listener);
      },
      () => {
        entry.consumers += 1;
        return this.lease(entry, server);
      },
    );
  }

  /**
   * Commit the default launch. Incompatible generations stop admitting consumers without
   * interrupting native work; compatible database bindings keep their process.
   */
  reconcileLaunch(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, target?: ExecutionTarget): void {
    const launch = normalizeLaunch(cliPath, cwd, environment, target);
    this.currentLaunch = { compatibility: launch.compatibility, key: launch.key };
    for (const entry of [...this.entries]) {
      if (entry.state.phase === 'closing') continue;
      if (this.isSuperseded(entry)) for (const listener of [...entry.supersessionListeners]) listener();
    }
    for (const entry of this.admitting) {
      if (entry.compatibility === launch.compatibility) {
        if (entry.consumers === 0 && entry.key !== launch.key) void this.retire(entry);
        continue;
      }
      entry.state = { phase: 'draining' };
      for (const listener of [...entry.retirementListeners]) listener();
      if (entry.consumers === 0) void this.retire(entry);
    }
  }

  /** Only the committed default launch may publish provider-wide metadata. */
  private isSuperseded(entry: ServerEntry): boolean {
    return this.currentLaunch !== null && entry.launchKey !== this.currentLaunch.key;
  }

  private async release(entry: ServerEntry): Promise<void> {
    entry.consumers -= 1;
    if (entry.consumers !== 0) return;
    // Retain one idle persistent server for repeated catalog/history calls: the committed
    // default launch, or a lone server before any launch is committed.
    const retained = this.currentLaunch ? entry.key === this.currentLaunch.key : this.admitting.length === 1;
    if (!entry.retainWhenIdle || !retained || entry.state.phase !== 'admitting' || !this.entries.has(entry)) {
      await this.retire(entry);
    }
  }

  private retire(entry: ServerEntry, error?: Error): Promise<void> {
    if (entry.state.phase === 'closing') return entry.state.completion;
    entry.retirementListeners.clear();
    entry.supersessionListeners.clear();
    const completion = entry.promise
      .then(server => this.close(server, error), () => undefined)
      .finally(() => { this.entries.delete(entry); });
    entry.state = { phase: 'closing', completion };
    return completion;
  }

  beginTransition(): void {
    this.targetEnvironment.reset();
    this.fence.beginTransition();
  }

  endTransition(): void { this.fence.endTransition(); }

  async invalidate(): Promise<void> {
    this.targetEnvironment.reset();
    this.fence.beginTransition();
    const previous = [...this.entries];
    this.generation.abort();
    this.generation = new AbortController();
    this.currentLaunch = null;
    try {
      await Promise.all(previous.map(entry => this.retire(entry, new Error('OpenCode server configuration changed.'))));
    } finally { this.fence.endTransition(); }
  }

  dispose(): Promise<void> {
    this.fence.dispose();
    return this.disposal.run(() => this.invalidate());
  }

  private async create(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, signal: AbortSignal, target?: ExecutionTarget): Promise<Server> {
    // Every consumer of a launched process shares this one check of the binary it runs.
    await verifyOpencodeNativeVersion(cliPath, environment, target, cwd);
    signal.throwIfAborted();
    const subscribers = new Set<Subscriber>();
    const config = await createOpencodeServerConfig(cwd, environment, target);
    let sessionToolRoute: SessionToolRoute | undefined;
    let client: OpencodeHTTPClient | undefined;
    try {
      sessionToolRoute = await this.sessionToolEndpoint?.registerMCPRoute(request => {
        const callerId = request.meta?.[CALLER_SESSION_META];
        const owners = [...subscribers].flatMap(subscriber => {
          const owner = typeof callerId === 'string' ? subscriber.sessionTools?.(callerId) : undefined;
          return owner ? [owner] : [];
        });
        const owner = owners.length === 1 ? owners[0] : undefined;
        return invokeSessionTool(request.name, request.args, {
          port: owner?.port, toolPolicy: owner?.toolPolicy,
          signal: owner ? AbortSignal.any([owner.signal, request.signal]) : request.signal,
        });
      });
      // Session instructions and the per-process route never enter the sharing key.
      const sessionToolServer = sessionToolRoute && await describeSessionToolServer(sessionToolRoute, cwd, environment, target);
      const artifacts = await prepareOpencodeLaunchArtifacts({ workspaceRoot: cwd, runtimeEnv: environment, target, sessionToolServer });
      signal.throwIfAborted();
      client = new OpencodeHTTPClient(cliPath, cwd, {
        ...environment, OPENCODE_CONFIG: opencodeTargetPath(config.file, target), OPENCODE_CONFIG_CONTENT: artifacts.configContent,
      }, target);
      const server: Server = { client, config, sessionToolRoute, disposal: new AsyncDisposal(), databasePath: artifacts.databasePath, subscribers, forms: new Map() };
      await config.initialize(error => { void this.close(server, error); });
      signal.throwIfAborted();
      return server;
    } catch (error) {
      sessionToolRoute?.dispose();
      try { await client?.dispose(); } finally { await config.dispose(); }
      throw error;
    }
  }

  private close(server: Server, error?: Error): Promise<void> {
    return server.disposal.run(async () => {
      server.sessionToolRoute?.dispose();
      if (error) await Promise.allSettled([...server.subscribers].map(async subscriber => subscriber.error(error)));
      server.subscribers.clear();
      server.forms.clear();
      await server.client.dispose(error);
      await server.config.dispose();
    });
  }
}

/** A consumer can release its requests and subscription without closing its peers' process. */
export class OpencodeServerLease {
  private readonly controller = new AbortController();
  private subscriber?: Subscriber;
  private readonly agentIds: string[] = [];
  private readonly disposal = new AsyncDisposal();
  private readonly unsubscribers = new Set<() => void>();

  constructor(
    private readonly server: Server,
    private readonly release: () => Promise<void>,
    private readonly failServer: (error: Error) => Promise<void>,
    private readonly subscribeGeneration: (event: 'retired' | 'superseded', listener: () => void) => () => void,
    private readonly retainLease: () => OpencodeServerLease,
  ) {}

  onRetired(listener: () => void): void {
    this.controller.signal.throwIfAborted();
    this.unsubscribers.add(this.subscribeGeneration('retired', listener));
  }

  /** Fires once another launch becomes the default; the process and its sessions stay usable. */
  onSuperseded(listener: () => void): void {
    this.controller.signal.throwIfAborted();
    this.unsubscribers.add(this.subscribeGeneration('superseded', listener));
  }

  /** Cleanup must borrow the exact generation that admitted a native session. */
  retain(): OpencodeServerLease {
    this.controller.signal.throwIfAborted();
    return this.retainLease();
  }

  get target(): ExecutionTarget { return this.server.client.target; }
  get workingDirectory(): string { return this.server.client.cwd; }
  get databasePath(): string | null { return this.server.databasePath; }
  /** When this generation's process started; native records older than it belong to an earlier process. */
  get serverStartedAt(): number | null { return this.server.client.startedAt; }
  signal(signal?: AbortSignal): AbortSignal { return this.server.client.signal(AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])])); }
  isReusable(): boolean { return !this.controller.signal.aborted && this.server.client.isReusable(); }
  request<T = unknown>(route: string, options: Parameters<OpencodeHTTPClient['request']>[1] = {}): Promise<T> {
    return this.server.client.request<T>(route, { ...options, signal: this.signal(options?.signal) });
  }

  /** Newer V2 integration reads wait for plugin/account activation before returning. */
  async waitForActivation(signal?: AbortSignal): Promise<void> {
    const ownedSignal = this.signal(signal);
    try {
      await this.request('/api/integration', { signal: ownedSignal, timeoutMs: 8_000 });
    } catch {
      // Readiness is best-effort: retain catalog polling for older versions or stalled plugins.
      ownedSignal.throwIfAborted();
    }
  }

  /**
   * OpenCode sends a first model request without the tools of a server that has not connected within two seconds,
   * and the WSL relay can take longer. Best-effort: a failed or stalled server must not block the session.
   */
  async waitForSessionTools(): Promise<void> {
    if (!this.server.sessionToolRoute || this.server.sessionToolsSettled) return;
    // Bounds a status request that never answers as well as the polling.
    const deadline = AbortSignal.timeout(SESSION_TOOLS_WAIT_MS);
    const signal = this.signal(deadline);
    let registeredBy: number | undefined;
    try {
      await pollOpencodeUntil(
        () => this.request<{ data: Array<{ name: string; status: { status: string } }> }>('/api/mcp', { signal }),
        // Servers are unlisted until OpenCode has loaded its configuration.
        ({ data }) => {
          const status = data.find(server => server.name === SESSION_TOOL_MCP_SERVER_NAME)?.status.status ?? 'pending';
          if (status !== 'connected') return status !== 'pending';
          // Tools register 100 ms after the server connects, and older v2 releases do not wait for that either.
          registeredBy ??= Date.now() + 250;
          return Date.now() >= registeredBy;
        },
        SESSION_TOOLS_WAIT_MS, signal, 100,
      );
    } catch {
      this.controller.signal.throwIfAborted();
      // A failed request says nothing about the tools, so the next session asks again.
      if (!deadline.aborted) return;
    }
    this.server.sessionToolsSettled = true;
  }

  async subscribe(event: Subscriber['event'], error: Subscriber['error'], interactive: Subscriber['interactive'], sessionTools?: Subscriber['sessionTools']): Promise<void> {
    this.controller.signal.throwIfAborted();
    const subscriber = { event, error, interactive, sessionTools };
    this.subscriber = subscriber;
    this.server.subscribers.add(subscriber);
    const signal = this.signal();
    let onAbort!: () => void;
    try {
      // Only admission belongs to this lease; the pending transport can still admit its peers.
      await Promise.race([
        subscribeToServer(this.server, this.failServer),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(toAbortError(signal, 'OpenCode event subscription aborted.'));
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]);
      signal.throwIfAborted();
    } finally { signal.removeEventListener('abort', onAbort); }
  }

  async refreshGlobalForms(): Promise<void> {
    const inventory = await this.request<{ data: Record<string, unknown>[] }>('/api/form');
    for (const form of inventory.data) {
      if (form.sessionID === 'global') dispatchServerEvent(this.server, { type: 'form.created', data: { form } });
    }
  }

  /** Copies native base agents under session-owned ids so instructions never leak across sessions. */
  async registerAgents(bases: readonly string[], system: string): Promise<Record<string, string>> {
    const signal = this.signal();
    type AgentCatalog = Record<string, unknown>[];
    const read = async (): Promise<AgentCatalog> => {
      const { data } = await this.request<{ data: AgentCatalog }>('/api/agent', { signal });
      // OpenCode publishes built-ins before loading project rules. Copying build then would
      // apply its default allow after project denies. Our auxiliary agents appear with config.
      const configured = Object.values(AUX_AGENT_IDS).some(id => data.some(agent => agent.id === id));
      return configured ? data : [];
    };
    const catalog = await pollOpencodeUntil(read, current => bases.every(base => current.some(agent => agent.id === base)), 10_000, signal);
    const mapping: Record<string, string> = {}, definitions: Record<string, Record<string, unknown>> = {};
    for (const base of bases) {
      const agent = catalog.find(agent => agent.id === base);
      if (!agent) throw new Error(`OpenCode managed agent is unavailable: ${base}`);
      const id = `${base}-${randomUUID()}`;
      const { id: _id, name: _name, model, ...definition } = agent;
      mapping[base] = id;
      definitions[id] = { ...definition, ...(isRecord(model) && typeof model.providerID === 'string' && typeof model.id === 'string' ? { model: `${model.providerID}/${model.id}` } : {}), system };
      this.agentIds.push(id);
    }
    await this.server.config.add(definitions);
    const isLoaded = (current: AgentCatalog): boolean => Object.values(mapping)
      .every(id => current.some(agent => agent.id === id && agent.system === system));
    if (!isLoaded(await pollOpencodeUntil(read, isLoaded, 10_000, signal))) throw new Error('OpenCode did not load the session system instructions.');
    return mapping;
  }

  dispose(): Promise<void> {
    return this.disposal.run(async () => {
      this.controller.abort();
      for (const unsubscribe of this.unsubscribers) unsubscribe();
      this.unsubscribers.clear();
      if (this.subscriber) this.server.subscribers.delete(this.subscriber);
      for (const [id, owner] of this.server.forms) {
        if (owner !== this.subscriber) continue;
        this.server.forms.delete(id);
        await this.server.client.request(`/api/session/global/form/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }
      try { await this.server.config.remove(this.agentIds); } finally { await this.release(); }
    });
  }
}

/** Shared stream callbacks retain the server, never the first subscribing lease. */
async function subscribeToServer(server: Server, failServer: (error: Error) => Promise<void>): Promise<void> {
  server.subscription ??= server.client.subscribe(event => dispatchServerEvent(server, event), error => { void failServer(error); });
  try { await server.subscription; }
  catch (error) { await failServer(error instanceof Error ? error : new Error(String(error))); throw error; }
}

function dispatchServerEvent(server: Server, event: OpencodeHTTPEvent): void {
  const form = isRecord(event.data.form) ? event.data.form : undefined;
  const sessionId = form?.sessionID ?? event.data.sessionID;
  if (sessionId === 'global') {
    const id = String(form?.id ?? event.data.requestID ?? event.data.id);
    if (event.type === 'form.created') {
      if (server.forms.has(id)) return;
      const owner = [...server.subscribers].find(subscriber => subscriber.interactive());
      if (!owner) return;
      server.forms.set(id, owner);
      owner.event(event);
    } else {
      server.forms.get(id)?.event(event);
      if (event.type === 'form.replied' || event.type === 'form.cancelled') server.forms.delete(id);
    }
    return;
  }
  for (const subscriber of server.subscribers) subscriber.event(event);
}

/** Borrows the shared service when available; otherwise owns one for this call only. */
export async function withOpencodeServerLease<T>(
  shared: OpencodeServerService | null | undefined, cliPath: string, cwd: string, environment: NodeJS.ProcessEnv,
  use: (lease: OpencodeServerLease) => Promise<T>,
  target?: ExecutionTarget,
): Promise<T> {
  const service = shared ?? new OpencodeServerService();
  try {
    const lease = await service.acquire(cliPath, cwd, environment, undefined, target);
    try { return await use(lease); } finally { await lease.dispose(); }
  } finally {
    if (!shared) await service.dispose();
  }
}

function normalizeLaunch(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, target?: ExecutionTarget) {
  const databasePath = resolveOpencodeDatabasePath(environment, target);
  const normalized = { ...environment, ...(databasePath ? { OPENCODE_DB: opencodeTargetPath(databasePath, target) } : {}) };
  const entries = Object.entries(normalized).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return {
    normalized,
    ephemeral: databasePath === ':memory:',
    key: JSON.stringify([cliPath, cwd, target?.method === 'wsl' ? target : undefined, entries]),
    // Database overrides remain legitimate historical bindings within the current launch environment.
    compatibility: JSON.stringify([cliPath, cwd, target?.method === 'wsl' ? target : undefined, entries.filter(([name]) => name !== 'OPENCODE_DB')]),
  };
}
