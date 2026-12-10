// @test-ci {"native":true,"inputs":["tests/helpers/providers/opencode/OpencodeNativePeer.cjs"]}
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { writeOpencodeNativePeer } from '@test/helpers/providers/opencode/OpencodeNativePeer';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { OpencodeConversationHistoryService } from '@/providers/opencode/history/OpencodeConversationHistoryService';

function writeNativeOpencode(root: string, options: { version: string }): string {
  return writeOpencodeNativePeer(path.join(root, 'opencode.cjs'), {
    scenario: 'history', ...options, logFile: path.join(root, 'native.log'), forkId: 'ses-child',
  });
}

function readNativeLog(root: string): Array<Record<string, unknown>> {
  const file = path.join(root, 'native.log');
  return existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    : [];
}

describe('OpenCode fork integration', () => {
  let root: string;
  beforeEach(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), 'claudian-opencode-fork-'))); });
  // Windows can keep a just-exited executable's image (the copied node.exe) locked briefly after the process is gone.
  // Only async `rm` retries that: Node 24's native `rmSync` neither retries "Permission denied" nor waits between attempts on Windows.
  afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  /** Builds a fork and reads it before its first send, which shows the source through `resumeAt`. */
  async function readPendingFork(
    cliPath: string,
    resumeAt = 'msg-assistant',
    // Without a caller-configured PATH, discovery prefers machine-wide installs (a CI runner's never-started
    // `C:\Program Files\nodejs\node.exe` can take seconds to cold-start); pin the already-running runtime instead.
    environment: NodeJS.ProcessEnv = { ...process.env, PATH: path.dirname(process.execPath) },
  ) {
    const databasePath = path.join(root, 'opencode.db');
    writeFileSync(databasePath, JSON.stringify({ 'ses-source': { messages: [
      { id: 'msg-user', type: 'user', time: { created: 1 }, text: 'Remember apples' },
      { id: 'msg-assistant', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: 'Reply' }] },
    ] } }));
    const history = new OpencodeConversationHistoryService();
    const context = { config: { cliPathsByHost: { [getInstallationKey()]: cliPath } }, environmentText: '', environment: { ...environment, OPENCODE_DB: databasePath } };
    const providerState = await history.buildForkProviderState('ses-source', resumeAt, { databasePath }, root, context);
    // Building the fork starts no native server; the fork is created at its first send.
    expect(readNativeLog(root)).toEqual([]);
    const hydrated = await history.hydrateConversationHistory({ sessionId: null, messages: [], providerState }, root, context);
    return hydrated.messages ?? [];
  }

  // Windows copies node.exe here, and a freshly copied executable can take seconds to launch.
  it('keeps a configured CLI sibling Node directory on PATH when reading a fork\'s source', { timeout: 30_000 }, async () => {
    const cliPath = writeNativeOpencode(root, { version: '2.0.12' });
    // The sibling runtime is the one the CLI's `env node` shebang must resolve.
    // POSIX links the runtime: executing a freshly written binary can fail with ETXTBSY.
    if (process.platform === 'win32') copyFileSync(process.execPath, path.join(root, 'node.exe'));
    else symlinkSync(process.execPath, path.join(root, 'node'));
    const messages = await readPendingFork(cliPath, 'msg-assistant', { ...process.env, PATH: '/restricted' });
    expect(messages.map(message => message.content)).toEqual(['Remember apples', 'Reply']);
    const launch = readNativeLog(root).find(entry => 'launch' in entry);
    expect(String(launch?.path).split(path.delimiter)).toContain(root);
    // The auxiliary server has exited before the read resolves; only the OS may still hold its image.
    expect(() => process.kill(Number(launch?.launch), 0)).toThrow();
  });

  it('reports a fork whose checkpoint is gone and shuts down the auxiliary server', async () => {
    const cliPath = writeNativeOpencode(root, { version: '2.0.12' });
    const messages = await readPendingFork(cliPath, 'msg-missing');
    expect(messages).toEqual([expect.objectContaining({ content: expect.stringContaining('checkpoint not found') })]);
    const launch = readNativeLog(root).find(entry => 'launch' in entry);
    // Shutdown completes before the read resolves, so the process is already gone.
    expect(() => process.kill(Number(launch?.launch), 0)).toThrow();
  });

  it('rejects an OpenCode v1 CLI before starting a native server', async () => {
    const cliPath = writeNativeOpencode(root, { version: '1.18.31' });
    const messages = await readPendingFork(cliPath);
    expect(messages).toEqual([expect.objectContaining({ content: expect.stringContaining('OpenCode v1 is no longer supported') })]);
    expect(readNativeLog(root)).toEqual([]);
  });
});
