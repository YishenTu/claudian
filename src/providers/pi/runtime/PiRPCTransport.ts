import type { Readable } from 'node:stream';

import { subscribeJSONLLines } from '@/utils/jsonlLines';
import { isRecord } from '@/utils/plainData';

import { writePiJSONL } from './PiJSONL';

const DEFAULT_TIMEOUT_MS = 30_000;

export type PiRPCRecord = Record<string, unknown>;
export type PiRPCEventHandler = (event: PiRPCRecord) => void;

export interface PiRPCStreams {
  input: Readable | NodeJS.ReadableStream;
  onClose?: (listener: (error?: Error) => void) => () => void;
  output: NodeJS.WritableStream;
}

interface PendingRequest {
  cleanup: () => void;
  reject: (error: Error) => void;
  resolve: (response: unknown) => void;
  type: string;
}

export class PiRPCTransportClosedError extends Error {
  constructor(message = 'Pi RPC transport closed') {
    super(message);
    this.name = 'PiRpcTransportClosedError';
  }
}

export class PiRPCResponseError extends Error {
  constructor(
    readonly commandType: string,
    message: string,
  ) {
    super(message);
    this.name = 'PiRpcResponseError';
  }
}

export class PiRPCTransport {
  private readonly closeListeners = new Set<(error?: Error) => void>();
  #state:
    | { phase: 'idle' | 'closed' }
    | { phase: 'listening'; unsubscribe: () => void } = { phase: 'idle' };
  private readonly eventHandlers = new Set<PiRPCEventHandler>();
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly handleOutputError = (error: unknown): void => {
    this.dispose(error instanceof Error ? error : new Error(String(error)));
  };
  private readonly handleOutputClose = (): void => {
    this.dispose(new PiRPCTransportClosedError('Pi RPC output closed'));
    this.streams.output.off('error', this.handleOutputError);
    this.streams.output.off('close', this.handleOutputClose);
  };

  constructor(
    private readonly streams: PiRPCStreams,
    private readonly defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  get isClosed(): boolean {
    return this.#state.phase === 'closed';
  }

  start(): void {
    if (this.#state.phase !== 'idle') return;

    this.streams.output.on('error', this.handleOutputError);
    this.streams.output.on('close', this.handleOutputClose);
    const unsubscribeLines = subscribeJSONLLines(
      this.streams.input,
      line => this.#handleLine(line),
      () => this.dispose(new PiRPCTransportClosedError('Pi RPC input closed')),
      error => this.dispose(error),
    );
    const unregisterClose = this.streams.onClose?.(error => this.dispose(error ?? new PiRPCTransportClosedError()));
    const unsubscribe = () => { unsubscribeLines(); unregisterClose?.(); };
    if (this.isClosed) unsubscribe();
    else this.#state = { phase: 'listening', unsubscribe };
  }

  onEvent(handler: PiRPCEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  request<T = unknown>(
    commandType: string,
    payload: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    this.start();
    if (this.isClosed) {
      return Promise.reject(new PiRPCTransportClosedError());
    }

    const id = `req_${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      let timer: number | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) {
          window.clearTimeout(timer);
        }
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      if (timeoutMs > 0) {
        timer = window.setTimeout(() => {
          this.pending.delete(id);
          cleanup();
          reject(new Error(`Request timeout: ${commandType} (${timeoutMs}ms)`));
        }, timeoutMs);
      }

      if (signal?.aborted) {
        cleanup();
        reject(new Error(`Request aborted: ${commandType}`));
        return;
      }
      if (signal) {
        onAbort = () => {
          this.pending.delete(id);
          cleanup();
          reject(new Error(`Request aborted: ${commandType}`));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        cleanup,
        reject,
        resolve: (response: unknown) => resolve(response as T),
        type: commandType,
      });

      try {
        this.#sendRaw({ id, type: commandType, ...payload });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        const transportError = error instanceof Error ? error : new Error(String(error));
        this.dispose(transportError);
        reject(transportError);
      }
    });
  }

  send(record: PiRPCRecord): void {
    this.start();
    if (this.isClosed) {
      return;
    }
    this.#sendRaw(record);
  }

  dispose(error: Error = new PiRPCTransportClosedError('Pi RPC transport disposed')): void {
    if (this.isClosed) {
      return;
    }

    const state = this.#state;
    this.#state = { phase: 'closed' };
    // In-flight writes can fail after disposal. Keep the output listeners until the stream closes.
    if (state.phase === 'listening') state.unsubscribe();
    this.#rejectAllPending(error);
    for (const listener of this.closeListeners) {
      try {
        listener(error);
      } catch {
        // Best-effort close notification.
      }
    }
    this.closeListeners.clear();
    this.eventHandlers.clear();
  }

  #sendRaw(record: PiRPCRecord): void {
    writePiJSONL(this.streams.output, record);
  }

  #handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }

    let record: PiRPCRecord;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) {
        return;
      }
      record = parsed;
    } catch {
      return;
    }

    if (record.type === 'response' && typeof record.id === 'string') {
      this.#handleResponse(record.id, record);
      return;
    }

    for (const handler of this.eventHandlers) {
      handler(record);
    }
  }

  #handleResponse(id: string, record: PiRPCRecord): void {
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }

    this.pending.delete(id);
    pending.cleanup();
    if (record.success === false) {
      const errorText = typeof record.error === 'string'
        ? record.error
        : `Pi RPC command failed: ${pending.type}`;
      pending.reject(new PiRPCResponseError(pending.type, errorText));
      return;
    }

    if ('result' in record) {
      pending.resolve(record.result);
      return;
    }
    if ('data' in record) {
      pending.resolve(record.data);
      return;
    }
    pending.resolve(record);
  }

  #rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
  }
}
