import { once } from 'node:events';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

/** Linux can print its listening URL before WSL2 publishes the port on Windows.
 * Probe only the socket so startup never replays credentials or requests. */
export async function waitForWSLLoopback(endpoint: URL, signal?: AbortSignal): Promise<void> {
  const host = endpoint.hostname === '[::1]' ? '::1' : endpoint.hostname;
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('Expected a WSL loopback address.');
  const deadline = AbortSignal.timeout(5_000);
  const startup = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (;;) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new Error('WSL did not forward the loopback port. Check localhostForwarding in .wslconfig.');
    const socket = createConnection({ host, port: Number(endpoint.port), signal: startup });
    try {
      await once(socket, 'connect');
      return;
    } catch (error) {
      if (!deadline.aborted && (error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
    } finally { socket.destroy(); }
    if (!deadline.aborted) await delay(100, undefined, { signal });
  }
}
