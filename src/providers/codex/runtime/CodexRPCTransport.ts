import {
  JSONRPCErrorResponse,
  type JSONRPCRequestId,
  JSONRPCTransport,
} from '@/core/rpc/JSONRPCTransport';

import type { CodexAppServerProcess } from './CodexAppServerProcess';
import type { JSONRPCError } from './codexAppServerTypes';

const DEFAULT_TIMEOUT_MS = 30_000;
const PROCESS_CLOSE_GRACE_MS = 3_000;

type NotificationHandler = (params: unknown) => void;
type ServerRequestHandler = (requestId: string | number, params: unknown) => Promise<unknown>;

export class CodexRPCResponseError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(error: JSONRPCError) {
    super(error.message);
    this.name = 'CodexRpcResponseError';
    this.code = error.code;
    this.data = error.data;
  }
}

export class CodexRPCTransport {
  #state:
    | { phase: 'idle'; notifications: Map<string, NotificationHandler>; requests: Map<string, ServerRequestHandler> }
    | { phase: 'listening'; transport: JSONRPCTransport; subscriptions: Map<string, () => void> }
    | { phase: 'disposed' } = { phase: 'idle', notifications: new Map(), requests: new Map() };

  constructor(private readonly proc: CodexAppServerProcess) {}

  start(): void {
    this.#connect();
  }

  #connect(): JSONRPCTransport | null {
    const state = this.#state;
    if (state.phase === 'disposed') return null;
    if (state.phase === 'listening') return state.transport;

    const transport = new JSONRPCTransport({
      input: this.proc.stdout,
      onClose: (listener) => {
        const exitHandler = (): void => {
          listener(new Error(this.#buildProcessExitMessage()));
        };
        this.proc.onExit(exitHandler);
        return () => this.proc.offExit(exitHandler);
      },
      output: this.proc.stdin,
    }, DEFAULT_TIMEOUT_MS, { streamCloseGraceMs: PROCESS_CLOSE_GRACE_MS });
    this.#state = { phase: 'listening', transport, subscriptions: new Map() };
    for (const [method, handler] of state.notifications) this.onNotification(method, handler);
    for (const [method, handler] of state.requests) this.onServerRequest(method, handler);
    transport.start();
    return transport;
  }

  async request<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    const transport = this.#connect();
    if (!transport) throw new Error('Transport disposed');

    try {
      return await transport.request<T>(method, params, { timeoutMs, signal });
    } catch (error) {
      if (error instanceof JSONRPCErrorResponse) {
        throw new CodexRPCResponseError({
          code: error.code,
          data: error.data,
          message: error.message,
        });
      }
      throw error;
    }
  }

  notify(method: string, params?: unknown): void {
    this.#connect()?.notify(method, params);
  }

  onNotification(method: string, handler: NotificationHandler): void {
    const state = this.#state;
    if (state.phase === 'idle') state.notifications.set(method, handler);
    if (state.phase === 'listening') {
      state.subscriptions.get(method)?.();
      state.subscriptions.set(method, state.transport.onNotification(method, handler));
    }
  }

  onServerRequest(method: string, handler: ServerRequestHandler): void {
    const state = this.#state;
    if (state.phase === 'idle') state.requests.set(method, handler);
    if (state.phase === 'listening') {
      // JSONRPCTransport already replaces the request handler for a method.
      state.transport.onRequest(method, (params, context) =>
        handler(context.requestId as Exclude<JSONRPCRequestId, null>, params));
    }
  }

  dispose(): void {
    const state = this.#state;
    this.#state = { phase: 'disposed' };
    if (state.phase === 'listening') state.transport.dispose(new Error('Transport disposed'));
  }

  #buildProcessExitMessage(): string {
    const stderr = this.proc.getStderrSnapshot();
    return stderr ? `App-server process exited\n\n${stderr}` : 'App-server process exited';
  }
}
