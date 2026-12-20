import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('lock verification rejects a removed direct dependency still required as a peer without rewriting the lock', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'claudian-lock-test-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  mkdirSync(path.join(cwd, 'scripts/mutation'), { recursive: true });
  for (const file of ['scripts/check-lockfiles.mjs', 'package.json', 'bun.lock', 'scripts/mutation/package.json', 'scripts/mutation/bun.lock']) {
    copyFileSync(file, path.join(cwd, file));
  }
  const check = () => spawnSync('bun', ['run', 'check:lockfile'], { cwd, encoding: 'utf8' });
  const lock = path.join(cwd, 'scripts/mutation/bun.lock');
  const original = readFileSync(lock, 'utf8').replace(/\r?\n/g, '\r\n');
  writeFileSync(lock, original);
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);

  const manifest = path.join(cwd, 'scripts/mutation/package.json');
  const tools = JSON.parse(readFileSync(manifest, 'utf8'));
  delete tools.dependencies['@stryker-mutator/core'];
  writeFileSync(manifest, JSON.stringify(tools));
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /scripts\/mutation\/bun\.lock/);
  assert.equal(readFileSync(lock, 'utf8'), original);
});
