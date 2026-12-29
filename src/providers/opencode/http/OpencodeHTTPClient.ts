import { randomBytes } from 'node:crypto';
import { type IncomingMessage, request } from 'node:http';
import { StringDecoder } from 'node:string_decoder';

import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { waitForWSLLoopback } from '@/core/process/execution-target/WSLLoopback';
import { ManagedStdioProcess } from '@/core/process/ManagedStdioProcess';
import { toAbortError } from '@/utils/abort';
import { LineBuffer } from '@/utils/LineBuffer';
import { isRecord } from '@/utils/plainData';

import { getOpencodeWSLForwardedEnvironment, opencodeEnvironment } from '../runtime/OpencodeExecutionTarget';

export interface OpencodeHTTPEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

export class OpencodeHTTPError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Native exits within milliseconds of EOF; the bound covers a slow WSL interop teardown.
const STDIN_CLOSE_GRACE_MS = 3_000;

/** One authenticated loopback server, owned through the native stdin lease. */
export class OpencodeHTTPClient {
  private readonly controller = new AbortController();
  private readonly password = randomBytes(32).toString('base64url');
  private readonly process: ManagedStdioProcess;
  #startup: { endpoint: Promise<string>; startedAt: number } | null = null;
  /** Epoch milliseconds just before the server process was spawned; null until a request starts it. */
  get startedAt(): number | null { return this.#startup?.startedAt ?? null; }

  readonly cwd: string;

  constructor(cliPath: string, cwd: string, environment: NodeJS.ProcessEnv, readonly target: ExecutionTarget = resolveExecutionTarget({ settings: { installationMethod: 'native-windows', wslDistroOverride: '' } })) {
    const env = opencodeEnvironment({ ...environment, OPENCODE_PASSWORD: this.password });
    const spec = buildTargetLaunchSpec({
      target, hostCwd: cwd, env, forwardEnvironment: getOpencodeWSLForwardedEnvironment(env),
      command: cliPath, args: ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
    });
    this.cwd = spec.targetCwd;
    // `serve --stdio` exits on EOF; a signal would stop only the launcher of a WSL server still holding vault files.
    this.process = new ManagedStdioProcess({ ...spec, cwd: spec.spawnCwd, stdinCloseGraceMs: STDIN_CLOSE_GRACE_MS });
  }

  signal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
  }

  isReusable(): boolean {
    return !this.controller.signal.aborted && this.process.getExitState() === null;
  }

  /** A request has started the server process; until then a reusable client has spawned nothing. */
  isStarted(): boolean {
    return this.#startup !== null && this.isReusable();
  }

  async request<T = unknown>(route: string, options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal; timeoutMs?: number;
  } = {}): Promise<T> {
    const response = await this.open(route, options);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const value of response) {
      const chunk = value as Buffer;
      size += chunk.length;
      if (size > 32 * 1024 * 1024) {
        response.destroy();
        throw new Error('OpenCode HTTP response exceeded the size limit.');
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (response.statusCode! < 200 || response.statusCode! >= 300) {
      let reference = '';
      try {
        const error: unknown = JSON.parse(text);
        if (isRecord(error) && typeof error.ref === 'string' && error.ref) reference = ` ref=${error.ref.slice(0, 1000)}`;
      } catch { /* Non-JSON errors still retain the HTTP status and response text. */ }
      throw new OpencodeHTTPError(response.statusCode!, `OpenCode HTTP request failed (${response.statusCode}): ${text.slice(0, 1000)}${reference}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Resolves once subscribed; any later disconnect is explicit, never silently loses output. */
  async subscribe(onEvent: (event: OpencodeHTTPEvent) => void, onError: (error: Error) => void): Promise<void> {
    const response = await this.open('/api/event', { streaming: true });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error('Could not subscribe to OpenCode events.');
    }
    let connected = false;
    const ready = new Promise<void>((resolve, reject) => {
      const decoder = new StringDecoder('utf8');
      const frames = new OpencodeSSEDecoder(event => {
        if (event.type === 'server.connected') { connected = true; window.clearTimeout(timer); resolve(); }
        onEvent(event);
      });
      const fail = (error: Error): void => {
        if (!connected) reject(error);
        if (!this.controller.signal.aborted) onError(error);
      };
      response.on('data', (chunk: Buffer) => {
        try {
          frames.push(decoder.write(chunk));
        } catch (error) { response.destroy(error instanceof Error ? error : new Error(String(error))); }
      });
      response.on('error', fail);
      response.on('end', () => fail(new Error('OpenCode event stream closed. Reopen the conversation to reload native history.')));
      const timer = window.setTimeout(() => {
        if (!connected) response.destroy(new Error('OpenCode event subscription timed out.'));
      }, 10_000);
      response.on('close', () => window.clearTimeout(timer));
      // A connected stream has no request deadline; native heartbeats keep the lease observable.
    });
    await ready;
  }

  async dispose(reason?: Error): Promise<void> {
    this.controller.abort(reason);
    await this.process.shutdown();
  }

  private async open(route: string, options: {
    method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number; streaming?: boolean;
  }): Promise<IncomingMessage> {
    const signal = this.signal(options.signal);
    signal.throwIfAborted();
    const { endpoint: ready } = this.#startup ??= {
      startedAt: Date.now(),
      endpoint: this.start().catch(async error => {
        this.controller.abort(error);
        await this.dispose();
        throw error;
      }),
    };
    // Cancelling a reader must not cancel the server startup shared by other readers.
    const endpoint = await new Promise<string>((resolve, reject) => {
      const onAbort = (): void => reject(toAbortError(signal, 'OpenCode HTTP request aborted.'));
      signal.addEventListener('abort', onAbort, { once: true });
      ready.then(
        endpoint => { signal.removeEventListener('abort', onAbort); resolve(endpoint); },
        error => { signal.removeEventListener('abort', onAbort); reject(error instanceof Error ? error : new Error(String(error))); },
      );
      if (signal.aborted) {
        signal.removeEventListener('abort', onAbort);
        onAbort();
      }
    });
    signal.throwIfAborted();
    const url = new URL(route, endpoint);
    // Callers provide paths, never credentials or arbitrary endpoints.
    if (url.origin !== endpoint) throw new Error('Invalid OpenCode API route.');
    url.searchParams.set('location[directory]', this.cwd);
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method: options.method ?? 'GET', signal,
        headers: {
          Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`,
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
      }, response => {
        if (options.streaming) window.clearTimeout(timer);
        resolve(response);
      });
      req.on('error', error => reject(this.target.method === 'wsl' && !signal.aborted
        ? new Error(`Cannot reach OpenCode in WSL on localhost. Enable localhostForwarding=true in [wsl2] in %UserProfile%\\.wslconfig and restart WSL, or use mirrored networking. ${error.message}`) : error));
      const timer = options.timeoutMs === 0 ? undefined : window.setTimeout(() => req.destroy(new Error('OpenCode HTTP request timed out.')), options.timeoutMs ?? 30_000);
      req.on('close', () => window.clearTimeout(timer));
      req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
    });
  }

  private async start(): Promise<string> {
    const signal = this.controller.signal;
    const endpoint = await new Promise<URL>((resolve, reject) => {
      let output: string | null = '';
      const finish = (result: URL | Error): void => {
        if (output === null) return;
        output = null;
        window.clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        if (result instanceof Error) reject(result); else resolve(result);
      };
      const onAbort = (): void => finish(new Error('OpenCode server startup aborted.'));
      const timeout = window.setTimeout(() => finish(new Error('OpenCode server startup timed out.')), 10_000);
      signal.addEventListener('abort', onAbort, { once: true });
      this.process.onError(() => finish(new Error('Could not start the OpenCode server.')));
      this.process.onClose(() => finish(new Error('OpenCode server closed before readiness.')));
      try {
        signal.throwIfAborted();
        this.process.start();
        this.process.stdout.on('data', (chunk: Buffer) => {
          if (output === null) return;
          output += chunk.toString('utf8');
          if (output.length > 16_384) { finish(new Error('Invalid OpenCode catalog server readiness response.')); return; }
          const end = output.indexOf('\n');
          if (end < 0) return;
          try {
            const ready: unknown = JSON.parse(output.slice(0, end));
            if (!isRecord(ready) || typeof ready.url !== 'string') throw new Error();
            const url = new URL(ready.url);
            if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw new Error();
            finish(url);
          } catch { finish(new Error('Invalid OpenCode catalog server readiness response.')); }
        });
      } catch { finish(new Error('Could not start the OpenCode server.')); }
    });
    if (this.target.method === 'wsl') await waitForWSLLoopback(endpoint, signal);
    return endpoint.origin;
  }
}

/** Re-reads native state that initializes asynchronously; returns the last value after the deadline. */
export async function pollOpencodeUntil<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number, signal: AbortSignal, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() >= deadline) return value;
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const onAbort = (): void => { window.clearTimeout(timer); reject(toAbortError(signal, 'OpenCode request aborted.')); };
      const timer = window.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, intervalMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** SSE framing scans each fragment once, including CRLF split across chunks. */
export class OpencodeSSEDecoder {
  private readonly lines = new LineBuffer(32 * 1024 * 1024);
  private data: string[] = [];
  private size = 0;

  constructor(private readonly onEvent: (event: OpencodeHTTPEvent) => void) {}

  push(text: string): void {
    this.lines.push(text, line => {
      if (line) {
        this.size += line.length + 1;
        this.checkSize();
        if (line.startsWith('data:')) this.data.push(line.slice(5).trimStart());
        return;
      }
      const data = this.data.join('\n');
      this.data = [];
      this.size = 0;
      if (!data) return;
      const event: unknown = JSON.parse(data);
      if (isRecord(event) && typeof event.type === 'string' && isRecord(event.data)) {
        this.onEvent(event as unknown as OpencodeHTTPEvent);
      }
    });
    this.checkSize();
  }

  private checkSize(): void {
    if (this.size + this.lines.bufferedLength > 32 * 1024 * 1024) {
      throw new Error('OpenCode event exceeded the size limit.');
    }
  }
}
