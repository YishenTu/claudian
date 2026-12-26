import type { TargetLaunchSpec } from '@/core/process/execution-target/types';
import type { SessionToolEndpoint, SessionToolRoute } from '@/core/session-tools/SessionToolEndpoint';
import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import type { SessionToolCallHandler } from '@/core/session-tools/sessionToolSpecs';
import { createWSLSessionToolRelay } from '@/core/session-tools/WSLSessionToolRelay';
import { asRecord } from '@/utils/plainData';

const SERVER_OPTIONS = {
  default_tools_approval_mode: 'approve',
  // Code mode otherwise leaves MCP tools out of the tool description. Codex before 0.147 ignores this key.
  omit_tools_from: ['deferred'],
};

const RELAY_STARTUP_WAIT_MS = 10_000;

export const CODEX_MCP_STARTUP_METHOD = 'mcpServer/startupStatus/updated';

/** One session's MCP route, described as the thread `config` that attaches it. The session disposes it. */
export class CodexSessionToolServer {
  #route: Promise<SessionToolRoute> | null = null;
  /** The WSL relay in the app-server that `launch` identifies. `settled` aborts once Codex reports its startup. */
  #relay: { phase: 'starting'; launch: TargetLaunchSpec; settled: AbortController } | { phase: 'ready'; launch: TargetLaunchSpec } | null = null;

  constructor(
    private readonly endpoint: SessionToolEndpoint,
    private readonly handler: SessionToolCallHandler,
  ) {}

  /** Codex merges `config` over the user's own, so their MCP servers stay available. */
  async threadConfig(launch: TargetLaunchSpec): Promise<Record<string, unknown>> {
    const registration = this.#route ??= this.endpoint.registerMCPRoute(this.handler);
    let route: SessionToolRoute;
    try {
      route = await registration;
    } catch (error) {
      if (this.#route === registration) this.#route = null;
      throw error;
    }
    if (launch.target.method !== 'wsl') this.#relay = null;
    // Reloading a thread there declares the tools at once and can put off the relay, and its report, until the turn.
    else if (this.#relay?.phase !== 'ready' || this.#relay.launch !== launch) {
      this.#relay = { phase: 'starting', launch, settled: new AbortController() };
    }
    // Linux cannot reach the host loopback under WSL's default NAT.
    const transport = launch.target.method === 'wsl'
      ? {
          ...await createWSLSessionToolRelay({
            target: launch.target, hostCwd: launch.spawnCwd, env: launch.env, route, mode: 'mcp',
          }),
          // Codex starts servers with a reduced environment; running a Windows executable needs this one.
          env_vars: ['WSL_INTEROP'],
          startup_timeout_sec: 30,
        }
      : { url: route.url, http_headers: { ...route.headers } };
    return { mcp_servers: { [SESSION_TOOL_MCP_SERVER_NAME]: { ...SERVER_OPTIONS, ...transport } } };
  }

  observeStartup(params: unknown): void {
    const update = asRecord(params);
    const relay = this.#relay;
    // Unloading an earlier load of the thread reports `cancelled`.
    if (relay?.phase !== 'starting' || update?.name !== SESSION_TOOL_MCP_SERVER_NAME
      || (update.status !== 'ready' && update.status !== 'failed')) return;
    this.#relay = update.status === 'ready' ? { phase: 'ready', launch: relay.launch } : null;
    relay.settled.abort();
  }

  /**
   * Codex starts a turn without the tools of a server that needs more than about a second to connect. The loopback
   * server is faster than that; the relay often is not. A failed or silent relay must not block the turn. A cancelled
   * turn leaves the relay starting, so the next one waits for it too.
   */
  async waitForRelay(signal: AbortSignal): Promise<void> {
    const relay = this.#relay;
    if (relay?.phase !== 'starting') return;
    const deadline = AbortSignal.timeout(RELAY_STARTUP_WAIT_MS);
    const done = AbortSignal.any([relay.settled.signal, signal, deadline]);
    if (!done.aborted) await new Promise(resolve => done.addEventListener('abort', resolve, { once: true }));
    if (deadline.aborted && this.#relay === relay) this.#relay = null;
  }

  /** Revokes the route, also when its registration is still pending. */
  dispose(): void {
    void this.#route?.then(route => route.dispose(), () => undefined);
  }
}

/** The thread and turn making an MCP call. A subagent shares its parent's server but names its own thread. */
export function readCodexMCPCaller(meta: Readonly<Record<string, unknown>> | undefined): { threadId: string; turnId: string } | null {
  const turn = asRecord(meta?.['x-codex-turn-metadata']);
  return typeof turn?.thread_id === 'string' && typeof turn.turn_id === 'string'
    ? { threadId: turn.thread_id, turnId: turn.turn_id }
    : null;
}
