import {
  type ChildProcessWithoutNullStreams,
  spawn as nodeSpawn,
} from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import crossSpawn from 'cross-spawn';

import {
  resolveWindowsCmdShimSpawnSpec,
  terminateSpawnedProcess,
  type WindowsCmdShimSpawnSpec,
} from '@/core/process/windowsCmdShim';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { asError } from '@/utils/error';

const DEFAULT_SIGKILL_TIMEOUT_MS = 3_000;
const DEFAULT_FINAL_SHUTDOWN_TIMEOUT_MS = 3_000;
const DEFAULT_STDERR_BUFFER_LIMIT = 8_000;
const spawn = crossSpawn as typeof nodeSpawn;

export interface ManagedStdioProcessOptions {
  args: string[];
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Bypass cross-spawn's implicit Windows shell fallback. */
  directSpawn?: boolean;
  killProcessTree?: boolean;
  sigkillTimeoutMs?: number;
  /** Shutdown first closes stdin and waits this long for a stdin-leased child to exit before signalling it. */
  stdinCloseGraceMs?: number;
  stderrBufferLimit?: number;
  windowsVerbatimArguments?: boolean;
}

export interface ManagedStdioProcessExitState {
  closed: boolean;
  code: number | null;
  error?: Error;
  signal: NodeJS.Signals | null;
}

type ErrorListener = (error: Error) => void;
type LifecycleListener = (state: ManagedStdioProcessExitState) => void;
/** The first error or exit, whichever ends the process for its owner; `error` is set unless it exited cleanly. */
type TerminationListener = (error?: Error) => void;
type TerminationDescriber = (code: number | null, signal: NodeJS.Signals | null) => Error;

type LiveProcess = {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly spawnSpec: WindowsCmdShimSpawnSpec;
} & ({ kind: 'spawning' } | { kind: 'running'; error?: Error });

/** Both live stages can be signalled. Exit and close events refine the final result. */
type ProcessState =
  | { kind: 'unstarted' }
  | LiveProcess
  | { kind: 'ended'; proc: ChildProcessWithoutNullStreams | null; exit: ManagedStdioProcessExitState };

export class ManagedStdioProcess {
  private state: ProcessState = { kind: 'unstarted' };
  private readonly closeListeners = new Set<LifecycleListener>();
  private readonly errorListeners = new Set<ErrorListener>();
  private readonly exitListeners = new Set<LifecycleListener>();
  // The first error can end the owner's work while the child still needs shutdown.
  private terminationListeners: Set<{ listener: TerminationListener; describe: TerminationDescriber }> | null = new Set();
  private readonly disposal = new AsyncDisposal();
  private stderrBuffer = '';
  private readonly stderrDecoder = new StringDecoder('utf8');

  readonly #ownsProcessGroup: boolean;

  constructor(private readonly options: ManagedStdioProcessOptions) {
    this.#ownsProcessGroup = options.killProcessTree === true && process.platform !== 'win32';
  }

  private get proc(): ChildProcessWithoutNullStreams | null {
    return this.state.kind === 'unstarted' ? null : this.state.proc;
  }

  private get alive(): boolean {
    return this.state.kind === 'spawning' || this.state.kind === 'running';
  }

  get stdin(): Writable {
    return this.#requireProcess().stdin;
  }

  get stdout(): Readable {
    return this.#requireProcess().stdout;
  }

  get stderr(): Readable {
    return this.#requireProcess().stderr;
  }

  start(): void {
    if (this.state.kind !== 'unstarted' || this.disposal.started) {
      return;
    }

    const resolvedSpawnSpec = resolveWindowsCmdShimSpawnSpec(this.options);

    let proc: ChildProcessWithoutNullStreams;
    try {
      const spawnProcess = this.options.directSpawn ? nodeSpawn : spawn;
      proc = spawnProcess(resolvedSpawnSpec.command, resolvedSpawnSpec.args, {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio: 'pipe',
        windowsHide: true,
        ...(this.#ownsProcessGroup ? { detached: true } : {}),
        ...(this.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      const spawnError = asError(error);
      this.state = { kind: 'ended', proc: null, exit: { closed: true, code: null, error: spawnError, signal: null } };
      this.#notifyError(spawnError);
      this.#clearLifecycleListeners();
      throw spawnError;
    }

    const alive = (
      (proc.exitCode === null || proc.exitCode === undefined)
      && (proc.signalCode === null || proc.signalCode === undefined)
      && !proc.killed
    );
    this.state = alive
      ? { kind: typeof proc.pid === 'number' ? 'running' : 'spawning', proc, spawnSpec: resolvedSpawnSpec }
      : { kind: 'ended', proc, exit: { closed: false, code: proc.exitCode ?? null, signal: proc.signalCode ?? null } };
    proc.stderr.on('data', this.handleStderr);
    proc.on('spawn', this.handleSpawn);
    proc.on('error', this.handleError);
    proc.on('exit', this.handleExit);
    proc.on('close', this.handleClose);
  }

  isStarted(): boolean {
    return this.proc !== null;
  }

  isAlive(): boolean {
    return this.alive;
  }

  getExitState(): ManagedStdioProcessExitState | null {
    if (this.state.kind === 'ended') return { ...this.state.exit };
    if (this.state.kind === 'running' && this.state.error) {
      return { closed: false, code: null, error: this.state.error, signal: null };
    }
    return null;
  }

  /**
   * Notifies once, on the first error or exit. A non-clean exit is reported with `describe`, unless an
   * earlier error already explains it.
   */
  onTerminated(listener: TerminationListener, describe: TerminationDescriber): () => void {
    const entry = { listener, describe };
    this.terminationListeners?.add(entry);
    return () => {
      this.terminationListeners?.delete(entry);
    };
  }

  getStderrSnapshot(): string {
    return this.stderrBuffer.trim();
  }

  onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  onExit(listener: LifecycleListener): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  onClose(listener: LifecycleListener): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  shutdown(): Promise<void> {
    return this.disposal.run(() => {
      const graceMs = this.options.stdinCloseGraceMs;
      return graceMs !== undefined && this.proc && this.alive
        ? this.#closeStdin(this.proc.stdin, graceMs).then(() => this.#terminate())
        : this.#terminate();
    });
  }

  /** A signal skips the child's own cleanup; on Windows it also stops only a WSL launcher, not its Linux command. */
  #closeStdin(stdin: Writable, graceMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => { window.clearTimeout(timer); offExit(); resolve(); };
      const timer = window.setTimeout(done, graceMs);
      const offExit = this.onExit(done);
      // A pipe the child already closed fails asynchronously; the deadline still bounds the wait.
      stdin.on('error', () => {}).end();
    });
  }

  #terminate(): Promise<void> {
    const state = this.state;
    if (state.kind === 'unstarted') return Promise.resolve();
    if (state.kind === 'ended') {
      if (state.proc) this.#killOwnedProcessGroup(state.proc, 'SIGKILL');
      return Promise.resolve();
    }

    const { proc, spawnSpec } = state;
    return new Promise<void>((resolve) => {
      // One deadline is active at a time, first for graceful exit, then for the final drain.
      const finish = (): void => {
        window.clearTimeout(deadline);
        unsubscribeExit();
        unsubscribeClose();
        // The root may exit before descendants that ignored its graceful signal.
        this.#killOwnedProcessGroup(proc, 'SIGKILL');
        resolve();
      };
      const abandon = (): void => {
        const error = this.#recordedError();
        this.state = { kind: 'ended', proc, exit: { closed: false, code: null, ...(error ? { error } : {}), signal: null } };
        this.#cleanupProcessListeners(proc);
        destroyStdio(proc);
        this.#clearLifecycleListeners();
        finish();
      };
      const unsubscribeExit = this.onExit(finish);
      const unsubscribeClose = this.onClose(finish);
      let deadline = window.setTimeout(() => {
        deadline = window.setTimeout(abandon, DEFAULT_FINAL_SHUTDOWN_TIMEOUT_MS);
        if (this.alive) this.#killProcess(proc, spawnSpec, 'SIGKILL');
      }, this.options.sigkillTimeoutMs ?? DEFAULT_SIGKILL_TIMEOUT_MS);
      this.#killProcess(proc, spawnSpec, 'SIGTERM');
    });
  }

  private readonly handleStderr = (chunk: Buffer | string): void => {
    if (Buffer.isBuffer(chunk)) {
      this.#appendStderr(this.stderrDecoder.write(chunk));
    } else if (chunk.length > 0) {
      this.#finalizeStderr();
      this.#appendStderr(chunk);
    }
  };

  private readonly handleError = (error: Error): void => {
    const state = this.state;
    if (state.kind === 'running') {
      state.error = error;
    } else if (state.kind === 'spawning') {
      this.state = { kind: 'ended', proc: state.proc, exit: { closed: false, code: null, error, signal: null } };
    } else if (state.kind === 'ended') {
      state.exit = { ...state.exit, closed: false, error };
    }
    this.#notifyError(error);
  };

  private readonly handleSpawn = (): void => {
    if (this.state.kind === 'spawning') this.state = { ...this.state, kind: 'running' };
  };

  private readonly handleExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    const error = this.#recordedError();
    this.state = { kind: 'ended', proc: this.proc, exit: { closed: false, code, ...(error ? { error } : {}), signal } };
    for (const listener of [...this.exitListeners]) {
      safelyNotify(() => listener(this.getExitState()!));
    }
    this.#notifyTerminated(code, signal);
  };

  private readonly handleClose = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    this.#finalizeStderr();
    const error = this.#recordedError();
    this.state = { kind: 'ended', proc: this.proc, exit: { closed: true, code, ...(error ? { error } : {}), signal } };
    for (const listener of [...this.closeListeners]) {
      safelyNotify(() => listener(this.getExitState()!));
    }
    this.#cleanupProcessListeners(this.proc);
    this.#clearLifecycleListeners();
  };

  #requireProcess(): ChildProcessWithoutNullStreams {
    if (!this.proc) {
      throw new Error('Managed stdio process is not started');
    }
    return this.proc;
  }

  #killProcess(proc: ChildProcessWithoutNullStreams, spec: WindowsCmdShimSpawnSpec, signal: NodeJS.Signals): boolean {
    try {
      if (this.#ownsProcessGroup) {
        return this.#killOwnedProcessGroup(proc, signal);
      }
      return terminateSpawnedProcess(proc, signal, spawn, spec);
    } catch {
      return false;
    }
  }

  #killOwnedProcessGroup(proc: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): boolean {
    if (!this.#ownsProcessGroup || !proc.pid) return false;
    try {
      process.kill(-proc.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  #recordedError(): Error | undefined {
    if (this.state.kind === 'running') return this.state.error;
    return this.state.kind === 'ended' ? this.state.exit.error : undefined;
  }

  #notifyError(error: Error): void {
    for (const listener of [...this.errorListeners]) {
      safelyNotify(() => listener(error));
    }
    this.#notifyTerminated(null, null, error);
  }

  #notifyTerminated(code: number | null, signal: NodeJS.Signals | null, error = this.#recordedError()): void {
    if (!this.terminationListeners) return;
    const entries = this.terminationListeners;
    this.terminationListeners = null;
    for (const { listener, describe } of entries) {
      const reported = error ?? (code === 0 && signal === null ? undefined : describe(code, signal));
      safelyNotify(() => listener(reported));
    }
  }

  #cleanupProcessListeners(proc: ChildProcessWithoutNullStreams | null): void {
    if (!proc) return;
    this.#finalizeStderr();
    proc.off('spawn', this.handleSpawn);
    proc.off('error', this.handleError);
    proc.off('exit', this.handleExit);
    proc.off('close', this.handleClose);
    proc.stderr.off('data', this.handleStderr);
  }

  #appendStderr(text: string): void {
    const limit = this.options.stderrBufferLimit ?? DEFAULT_STDERR_BUFFER_LIMIT;
    const content = `${this.stderrBuffer}${text}`;
    const tail = content.slice(-limit);
    const cut = content.length - tail.length;
    // If the cut splits a valid surrogate pair, omit its remaining half too.
    this.stderrBuffer = cut > 0 && (content.codePointAt(cut - 1) ?? 0) > 0xffff ? tail.slice(1) : tail;
  }

  #finalizeStderr(): void {
    this.#appendStderr(this.stderrDecoder.end());
  }

  #clearLifecycleListeners(): void {
    this.errorListeners.clear();
    this.exitListeners.clear();
    this.closeListeners.clear();
    this.terminationListeners = null;
  }
}

function destroyStdio(proc: ChildProcessWithoutNullStreams): void {
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    try {
      stream.destroy();
    } catch {
      // The final shutdown deadline remains bounded even if a stream misbehaves.
    }
  }
}

function safelyNotify(callback: () => void): void {
  try {
    callback();
  } catch {
    // Lifecycle observers cannot interrupt process cleanup.
  }
}

export function formatProcessExit(code: number | null, signal: string | null): string {
  if (signal) return `signal ${signal}`;
  if (code === null) return 'unknown';
  return `code ${code}`;
}
