import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('a Bun release commits matching manifests and tags the bare version accepted by CI', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'claudian-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'tag.gpgSign', 'false');
  git('config', 'core.hooksPath', 'no-hooks');
  mkdirSync(path.join(cwd, 'scripts'));
  for (const file of ['release.mjs', 'check-release-version.mjs']) {
    copyFileSync(path.join('scripts', file), path.join(cwd, 'scripts', file));
  }
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
    name: 'release-test', version: '1.2.3', scripts: { release: scripts.release },
  }));
  const manifest = path.join(cwd, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ id: 'plugin', version: '1.2.3' }));
  git('add', '.');
  git('commit', '-qm', 'initial');

  const release = () => spawnSync('bun', ['run', 'release', 'patch'], { cwd, encoding: 'utf8' });
  const result = release();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('tag', '--points-at', 'HEAD'), '1.2.4');
  assert.equal(git('log', '-1', '--format=%s'), '1.2.4');
  assert.equal(git('status', '--porcelain', '-uno'), '');
  assert.deepEqual(JSON.parse(git('show', 'HEAD:manifest.json')), { id: 'plugin', version: '1.2.4' });
  execFileSync(process.execPath, ['scripts/check-release-version.mjs', '1.2.4'], { cwd });

  writeFileSync(manifest, 'uncommitted');
  assert.notEqual(release().status, 0);
  assert.equal(readFileSync(manifest, 'utf8'), 'uncommitted');
  assert.equal(git('tag'), '1.2.4');
});
