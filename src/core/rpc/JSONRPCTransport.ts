import { asError } from '@/utils/error';
import { subscribeJSONLLines } from '@/utils/jsonlLines';
import { isRecord } from '@/utils/plainData';

const DEFAULT_TIMEOUT_MS = 30_000;

export type JSONRPCRequestId = number | string | null;

interface JSONRPCRequestMessage {
  id: JSONRPCRequestId;
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

interface JSONRPCNotificationMessage {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

interface JSONRPCResponseMessage {
  error?: {
    code: number;
    data?: unknown;
    message: string;
  };
  id: JSONRPCRequestId;
  jsonrpc: '2.0';
  result?: unknown;
}

type JSONRPCMessage =
  | JSONRPCRequestMessage
  | JSONRPCNotificationMessage
  | JSONRPCResponseMessage;

export interface JSONRPCMessageStreams {
  input: NodeJS.ReadableStream;
  onClose?: (listener: (error?: Error) => void) => () => void;
  output: NodeJS.WritableStream;
}

export interface JSONRPCRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface JSONRPCTransportOptions {
  streamCloseGraceMs?: number;
}

export interface JSONRPCRequestHandlerContext {
  requestId: JSONRPCRequestId;
}

export type JSONRPCNotificationHandler = (params: unknown) => void | Promise<void>;
export type JSONRPCRequestHandler = (
  params: unknown,
  context: JSONRPCRequestHandlerContext,
) => unknown;

interface PendingRequest {
  cleanup: () => void;
  method: string;
  reject: (error: Error) => void;
  resolve: (result: unknown) => void;
}

export class JSONRPCTransportClosedError extends Error {
  constructor(message = 'JSON-RPC transport closed') {
    super(message);
    this.name = 'JsonRpcTransportClosedError';
  }
}

export class JSONRPCErrorResponse extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcErrorResponse';
  }
}

export class JSONRPCTransport {
  private state:
    | { phase: 'idle' | 'disposed' }
    | { phase: 'listening'; unsubscribe: () => void }
    | { phase: 'closing'; unsubscribe: () => void; timer: number } = { phase: 'idle' };
  private nextId = 1;
  private readonly notificationHandlers = new Map<string, Set<JSONRPCNotificationHandler>>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly requestHandlers = new Map<string, JSONRPCRequestHandler>();
  private get disposed(): boolean {
    return this.state.phase === 'disposed';
  }

  constructor(
    private readonly streams: JSONRPCMessageStreams,
    private readonly defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    private readonly options: JSONRPCTransportOptions = {},
  ) {}

  start(): void {
    if (this.state.phase !== 'idle') return;

    // node:readline also splits on U+2028/U+2029, which JSON strings may contain literally.
    const unsubscribeInput = subscribeJSONLLines(
      this.streams.input,
      line => this.#handleLine(line),
      () => this.#closeFromStream('JSON-RPC input closed'),
    );

    const unsubscribers = [
      unsubscribeInput,
      subscribeStreamEvent(this.streams.input, 'error', (error?: unknown) => {
        this.#closeFromUnknown(error, 'JSON-RPC input error');
      }),
      subscribeStreamEvent(this.streams.output, 'error', (error?: unknown) => {
        this.#closeFromUnknown(error, 'JSON-RPC output error');
      }),
      subscribeStreamEvent(this.streams.output, 'close', () => {
        this.#closeFromStream('JSON-RPC output closed');
      }),
    ];
    this.state = {
      phase: 'listening',
      unsubscribe: () => {
        for (const unsubscribe of unsubscribers.reverse()) unsubscribe();
      },
    };
    const offClose = this.streams.onClose?.(error => this.dispose(error ?? new JSONRPCTransportClosedError()));
    if (offClose) unsubscribers.push(offClose);
  }

  onNotification(method: string, handler: JSONRPCNotificationHandler): () => void {
    if (this.disposed) return () => {};
    let handlers = this.notificationHandlers.get(method);
    if (!handlers) {
      handlers = new Set();
      this.notificationHandlers.set(method, handlers);
    }
    handlers.add(handler);

    return () => {
      const current = this.notificationHandlers.get(method);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.notificationHandlers.delete(method);
    };
  }

  onRequest(method: string, handler: JSONRPCRequestHandler): () => void {
    if (this.disposed) return () => {};
    this.requestHandlers.set(method, handler);
    return () => {
      if (this.requestHandlers.get(method) === handler) {
        this.requestHandlers.delete(method);
      }
    };
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options: JSONRPCRequestOptions = {},
  ): Promise<T> {
    this.start();
    if (this.disposed) throw new JSONRPCTransportClosedError();

    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      let timer: number | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) window.clearTimeout(timer);
        if (onAbort && options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      if (timeoutMs > 0) {
        timer = window.setTimeout(() => {
          this.pending.delete(id);
          cleanup();
          reject(new Error(`Request timeout: ${method} (${timeoutMs}ms)`));
        }, timeoutMs);
      }

      if (options.signal?.aborted) {
        cleanup();
        reject(new Error(`Request aborted: ${method}`));
        return;
      }
      if (options.signal) {
        onAbort = () => {
          this.pending.delete(id);
          cleanup();
          reject(new Error(`Request aborted: ${method}`));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        cleanup,
        method,
        reject,
        resolve: result => resolve(result as T),
      });

      try {
        this.#sendRaw({ id, jsonrpc: '2.0', method, params });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        const transportError = asError(error);
        this.dispose(transportError);
        reject(transportError);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.start();
    if (this.disposed) return;
    this.#trySendRaw({ jsonrpc: '2.0', method, params });
  }

  flush(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      try {
        this.streams.output.write('', (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(asError(error));
      }
    });
  }

  dispose(error: Error = new JSONRPCTransportClosedError('JSON-RPC transport disposed')): void {
    if (this.disposed) return;
    const previous = this.state;
    this.state = { phase: 'disposed' };
    if (previous.phase === 'closing') window.clearTimeout(previous.timer);
    if ('unsubscribe' in previous) previous.unsubscribe();

    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();

    this.notificationHandlers.clear();
    this.requestHandlers.clear();
  }

  #closeFromUnknown(error: unknown, fallbackMessage: string): void {
    if (this.disposed) return;
    this.dispose(error instanceof Error
      ? error
      : new JSONRPCTransportClosedError(fallbackMessage));
  }

  #closeFromStream(message: string): void {
    if (this.state.phase !== 'listening') return;

    const graceMs = this.options.streamCloseGraceMs ?? 0;
    const error = new JSONRPCTransportClosedError(message);
    if (!this.streams.onClose || graceMs <= 0) {
      this.dispose(error);
      return;
    }

    this.state = {
      phase: 'closing',
      unsubscribe: this.state.unsubscribe,
      timer: window.setTimeout(() => this.dispose(error), graceMs),
    };
  }

  #handleLine(line: string): void {
    if (!line.trim()) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const message = parsed as unknown as JSONRPCMessage;

    if ('id' in message && !('method' in message)) {
      this.#handleResponse(message);
      return;
    }
    if ('method' in message && 'id' in message) {
      this.handleRequest(message);
      return;
    }
    if ('method' in message) this.handleNotification(message);
  }

  #handleResponse(message: JSONRPCResponseMessage): void {
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;

    this.pending.delete(message.id);
    pending.cleanup();
    if (message.error) {
      pending.reject(new JSONRPCErrorResponse(
        pending.method,
        message.error.code,
        message.error.message,
        message.error.data,
      ));
      return;
    }
    pending.resolve(message.result);
  }

  private handleNotification(message: JSONRPCNotificationMessage): void {
    const handlers = this.notificationHandlers.get(message.method);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      void Promise.resolve().then(() => handler(message.params)).catch(() => {
        // Notification failures are non-fatal to the transport.
      });
    }
  }

  private handleRequest(message: JSONRPCRequestMessage): void {
    const handler = this.requestHandlers.get(message.method);
    if (!handler) {
      this.#trySendRaw({
        error: {
          code: -32601,
          message: `Unhandled server request: ${message.method}`,
        },
        id: message.id,
        jsonrpc: '2.0',
      });
      return;
    }

    const context: JSONRPCRequestHandlerContext = {
      requestId: message.id,
    };
    void Promise.resolve().then(() => handler(message.params, context)).then(
      result => this.#trySendRaw({ id: message.id, jsonrpc: '2.0', result }),
      error => this.#trySendRaw({
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : 'Internal error',
        },
        id: message.id,
        jsonrpc: '2.0',
      }),
    );
  }

  #sendRaw(message: JSONRPCMessage): void {
    if (this.disposed) throw new JSONRPCTransportClosedError();
    this.streams.output.write(`${JSON.stringify(message)}\n`);
  }

  #trySendRaw(message: JSONRPCMessage): void {
    try {
      this.#sendRaw(message);
    } catch (error) {
      this.dispose(asError(error));
    }
  }
}

function subscribeStreamEvent(
  stream: NodeJS.ReadableStream | NodeJS.WritableStream,
  eventName: string,
  listener: (...args: unknown[]) => void,
): () => void {
  stream.on(eventName, listener);
  return () => {
    stream.off(eventName, listener);
  };
}
