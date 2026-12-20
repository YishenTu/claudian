import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const readLock = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');

// Frozen installs can accept a removed direct dependency that remains a peer.
// Refresh copies so the check also compares the recorded manifest without changing the checkout.
function checkLockfile(directory, flags) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'claudian-lock-'));
  try {
    const lock = path.posix.join(directory, 'bun.lock');
    const copy = path.join(scratch, 'bun.lock');
    copyFileSync(path.join(directory, 'package.json'), path.join(scratch, 'package.json'));
    copyFileSync(lock, copy);
    const args = ['install', '--lockfile-only', '--ignore-scripts', ...flags];
    execFileSync('bun', args, { cwd: scratch, stdio: 'inherit' });
    if (readLock(lock) !== readLock(copy)) {
      const location = directory === '.' ? 'the repository root' : directory;
      throw new Error(`${lock} is stale. Run bun ${args.join(' ')} in ${location}.`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

checkLockfile('.', []);
checkLockfile('scripts/mutation', ['--omit=peer']);
