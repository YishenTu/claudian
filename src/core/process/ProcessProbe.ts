import { ManagedStdioProcess, type ManagedStdioProcessOptions } from './ManagedStdioProcess';

/**
 * Deadline for a probe launched through wsl.exe. Starting a command in a cold or loaded distro can take
 * several seconds, so a native-process deadline would misreport a working WSL installation as missing.
 */
export const WSL_PROCESS_PROBE_TIMEOUT_MS = 20_000;

/**
 * Default deadline for a native probe. A cold start on a loaded Windows host (antivirus scanning, Node startup) can
 * exceed 5 seconds; a probe that answers returns immediately, so only a hung command waits this long.
 */
const NATIVE_PROCESS_PROBE_TIMEOUT_MS = 15_000;

/** Runs a bounded, read-only command without sharing a chat process. */
export async function runProcessProbe(
  options: ManagedStdioProcessOptions & { signal?: AbortSignal },
  timeoutMs = NATIVE_PROCESS_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  if (options.signal?.aborted) return null;
  const process = new ManagedStdioProcess(options);
  const output: Buffer[] = [];
  let outputBytes = 0;
  let pending: { timer: number; abort: () => void } | null = null;
  const clear = () => {
    if (!pending) return;
    window.clearTimeout(pending.timer);
    options.signal?.removeEventListener('abort', pending.abort);
    pending = null;
  };
  try {
    return await new Promise<string | null>((resolve) => {
      const finish = (value: string | null): void => {
        if (!pending) return;
        clear();
        resolve(value);
      };
      const abort = () => finish(null);
      pending = { timer: window.setTimeout(abort, timeoutMs), abort };
      options.signal?.addEventListener('abort', abort, { once: true });
      process.onError(() => finish(null));
      process.onClose(({ code, error }) => finish(
        code === 0 && !error ? Buffer.concat(output).toString('utf8') : null,
      ));
      process.start();
      process.stdin.end();
      process.stdout.on('data', (chunk: Buffer | string) => {
        if (!pending) return;
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        outputBytes += bytes.length;
        if (outputBytes > 16_384) {
          finish(null);
          return;
        }
        output.push(bytes);
      });
    });
  } catch {
    return null;
  } finally {
    clear();
    await process.shutdown();
  }
}
