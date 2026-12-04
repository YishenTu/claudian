import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  decodeGrokSessionCwd,
  encodeGrokSessionCwd,
  resolveGrokSessionCwd,
  resolveGrokSessionDirectory,
} from '@/providers/grok/history/GrokHistoryPathResolver';

describe('GrokHistoryPathResolver', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-history-path-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { force: true, recursive: true });
  });

  it('resolves default and custom homes using the percent-encoded cwd', async () => {
    const vaultPath = path.join(tempRoot, 'vault');
    const sessionId = 'session-default';
    const defaultDirectory = path.join(
      tempRoot,
      '.grok',
      'sessions',
      encodeGrokSessionCwd(vaultPath),
      sessionId,
    );
    fs.mkdirSync(defaultDirectory, { recursive: true });

    expect(await resolveGrokSessionDirectory(undefined, sessionId, vaultPath, {
      environment: { HOME: tempRoot },
    })).toBe(defaultDirectory);

    const customHome = path.join(tempRoot, 'custom-grok');
    const customDirectory = path.join(
      customHome,
      'sessions',
      encodeGrokSessionCwd(vaultPath),
      'session-custom',
    );
    fs.mkdirSync(customDirectory, { recursive: true });
    expect(await resolveGrokSessionDirectory(undefined, 'session-custom', vaultPath, {
      environment: { GROK_HOME: customHome, HOME: tempRoot },
    })).toBe(customDirectory);
  });

  it('round-trips an encoded source cwd and rejects non-canonical directory names', () => {
    const sourceCwd = path.join(tempRoot, 'previous vault');
    const encoded = encodeGrokSessionCwd(sourceCwd);

    expect(decodeGrokSessionCwd(encoded)).toBe(path.resolve(sourceCwd));
    expect(decodeGrokSessionCwd('not-an-absolute-path')).toBeNull();
    expect(decodeGrokSessionCwd('%E0%A4%A')).toBeNull();
  });

  it('resolves a hash-based Grok session cwd from its metadata file', async () => {
    const sourceCwd = path.join(tempRoot, 'a'.repeat(260), 'vault');
    const cwdDirectory = path.join(tempRoot, '.grok', 'sessions', 'vault-0123456789abcdef');
    const sessionDirectory = path.join(cwdDirectory, 'session-hashed-cwd');
    fs.mkdirSync(sessionDirectory, { recursive: true });
    fs.writeFileSync(path.join(cwdDirectory, '.cwd'), sourceCwd);

    expect(await resolveGrokSessionCwd(sessionDirectory)).toBe(path.resolve(sourceCwd));
  });

  it('never crosses from a configured home into the default home', async () => {
    const vaultPath = path.join(tempRoot, 'vault');
    const sessionId = 'session-collision';
    const customHome = path.join(tempRoot, 'custom-grok');
    const customDirectory = path.join(
      customHome,
      'sessions',
      encodeGrokSessionCwd(vaultPath),
      sessionId,
    );
    const defaultDirectory = path.join(
      tempRoot,
      '.grok',
      'sessions',
      '%2Fprevious%2Fvault',
      sessionId,
    );
    fs.mkdirSync(customDirectory, { recursive: true });
    fs.mkdirSync(defaultDirectory, { recursive: true });
    const context = { environment: { GROK_HOME: customHome, HOME: tempRoot } };

    expect(await resolveGrokSessionDirectory(
      defaultDirectory,
      sessionId,
      vaultPath,
      context,
    )).toBe(customDirectory);

    fs.rmSync(customDirectory, { recursive: true });
    expect(await resolveGrokSessionDirectory(
      defaultDirectory,
      sessionId,
      vaultPath,
      context,
    )).toBeNull();
  });

  it('uses the default home only when GROK_HOME is absent or blank', async () => {
    const vaultPath = path.join(tempRoot, 'vault');
    const sessionId = 'session-default-fallback';
    const defaultDirectory = path.join(
      tempRoot,
      '.grok',
      'sessions',
      encodeGrokSessionCwd(vaultPath),
      sessionId,
    );
    fs.mkdirSync(defaultDirectory, { recursive: true });

    expect(await resolveGrokSessionDirectory(undefined, sessionId, vaultPath, {
      environment: { HOME: tempRoot },
    })).toBe(defaultDirectory);
    expect(await resolveGrokSessionDirectory(undefined, sessionId, vaultPath, {
      environment: { GROK_HOME: '   ', HOME: tempRoot },
    })).toBe(defaultDirectory);
    expect(await resolveGrokSessionDirectory(undefined, sessionId, vaultPath, {
      environment: { GROK_HOME: 'relative-grok-home', HOME: tempRoot },
    })).toBeNull();
  });

  it('repairs moved-vault paths through a bounded exact-id fallback', async () => {
    const sessionId = 'session-moved';
    const movedDirectory = path.join(
      tempRoot,
      '.grok',
      'sessions',
      '%2Fold%2Fvault',
      sessionId,
    );
    fs.mkdirSync(movedDirectory, { recursive: true });

    expect(await resolveGrokSessionDirectory(
      path.join(tempRoot, 'outside', sessionId),
      sessionId,
      path.join(tempRoot, 'new-vault'),
      { environment: { HOME: tempRoot } },
    )).toBe(movedDirectory);

    // The scan visits at most 1,024 cwd directories in listing order.
    const home = path.join(tempRoot, 'crowded-home');
    const sessionsRoot = path.join(home, '.grok', 'sessions');
    for (let index = 0; index <= 1_024; index++) fs.mkdirSync(path.join(sessionsRoot, `%2Fvault-${index}`), { recursive: true });
    const listing = fs.readdirSync(sessionsRoot);
    fs.mkdirSync(path.join(sessionsRoot, listing[1_023], 'session-last-scanned'));
    fs.mkdirSync(path.join(sessionsRoot, listing[1_024], 'session-beyond-bound'));
    const resolve = (id: string) => resolveGrokSessionDirectory(undefined, id, path.join(tempRoot, 'new-vault'), { environment: { HOME: home } });
    expect(await resolve('session-last-scanned')).toBe(path.join(sessionsRoot, listing[1_023], 'session-last-scanned'));
    expect(await resolve('session-beyond-bound')).toBeNull();
  });

  it('rejects traversal, outside-root hints, and mismatched ids', async () => {
    const sessionsRoot = path.join(tempRoot, '.grok', 'sessions');
    const valid = path.join(sessionsRoot, '%2Fvault', 'session-valid');
    fs.mkdirSync(valid, { recursive: true });

    expect(await resolveGrokSessionDirectory(
      path.join(tempRoot, 'outside', 'session-valid'),
      '../session-valid',
      '/vault',
      { environment: { HOME: tempRoot } },
    )).toBeNull();
    expect(await resolveGrokSessionDirectory(
      path.join(sessionsRoot, '%2Fvault', 'other-session'),
      'session-valid',
      '/missing-vault',
      { environment: { HOME: tempRoot } },
    )).toBe(valid);
  });

  it('accepts a symlinked session directory found under the effective home', async () => {
    if (process.platform === 'win32') return;

    const vaultPath = path.join(tempRoot, 'vault');
    const sessionId = 'session-symlink';
    const customHome = path.join(tempRoot, 'custom-grok');
    const cwdDirectory = path.join(
      customHome,
      'sessions',
      encodeGrokSessionCwd(vaultPath),
    );
    const outsideDirectory = path.join(tempRoot, 'outside', sessionId);
    fs.mkdirSync(cwdDirectory, { recursive: true });
    fs.mkdirSync(outsideDirectory, { recursive: true });
    const sessionDirectory = path.join(cwdDirectory, sessionId);
    fs.symlinkSync(outsideDirectory, sessionDirectory, 'dir');

    expect(await resolveGrokSessionDirectory(undefined, sessionId, vaultPath, {
      environment: { GROK_HOME: customHome, HOME: tempRoot },
    })).toBe(sessionDirectory);
    expect(await resolveGrokSessionDirectory(undefined, sessionId, '/missing-vault', {
      environment: { GROK_HOME: customHome, HOME: tempRoot },
    })).toBe(sessionDirectory);
  });
});
