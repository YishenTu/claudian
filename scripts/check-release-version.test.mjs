import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { URL } from 'node:url';

import { validateReleaseVersions } from './check-release-version.mjs';

test('accepts matching release, package, and manifest versions', () => {
  for (const tag of ['2.0.31', '0.2.3', '1.0.0', '0.0.0', '2.3.10', '12.23.100', '1.2.3-rc.1', '1.2.3+build.01',
    '1.2.3-rc.1+build.01', '1.2.3-0.01a.-+build.00', '1.2.3--+-',
    '123456789012345678901234567890.0.0-9999999999999999999999+00']) {
    assert.doesNotThrow(() => validateReleaseVersions({
      tag,
      packageVersion: tag,
      manifestVersion: tag,
    }));
  }
});

for (const tag of [
  '01.2.3', '1.02.3', '1.2.03', '01.2.3-rc.1',
  '1.2.3-rc..1', '1.2.3-01', '1.2.3-rc.01+build.1',
  '1.2.3+.', '1.2.3+build..1', '1.2.3-rc.+build.1', '1.2.3-rc.1+build.',
  '1.2.3-rc_1', '1.2.3+bé', '1.2.3\n', ' 1.2.3', '1.2.3 ',
]) {
  test(`rejects aligned invalid release version ${JSON.stringify(tag)}`, () => {
    assert.throws(() => validateReleaseVersions({
      tag,
      packageVersion: tag,
      manifestVersion: tag,
    }), /Invalid or missing release tag/);
  });
}

test('release CLI checks each version source and reports failures on stderr', t => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'claudian-release-version-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'scripts'));
  const script = path.join(root, 'scripts/check-release-version.mjs');
  copyFileSync(new URL('./check-release-version.mjs', import.meta.url), script);

  function check(tag, packageVersion, manifestVersion, expectedError = '') {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: packageVersion }));
    writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ version: manifestVersion }));
    const result = spawnSync(process.execPath, [script, tag], { cwd: root, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, expectedError ? 1 : 0, result.stderr || expectedError);
    assert.equal(result.stderr, expectedError);
    assert.equal(result.stdout, '');
  }

  const release = '1.2.3-rc.1+build.01';
  check(release, release, release);
  check('1.2.3\n', '1.2.3\n', '1.2.3\n', 'Invalid or missing release tag: "1.2.3\\n"\n');
  for (const [tag, packageVersion, manifestVersion] of [
    ['2.0.32', '2.0.31', '2.0.31'],
    ['2.0.32', '2.0.31', '2.0.32'],
    ['2.0.32', '2.0.32', '2.0.31'],
    [release, '1.2.3-rc.1+build.02', release],
  ]) {
    check(tag, packageVersion, manifestVersion,
      `Release version mismatch: tag=${tag}, package.json=${packageVersion}, manifest.json=${manifestVersion}\n`);
  }
});

test('rejects malformed or missing release tags', () => {
  for (const tag of [undefined, '', 'v2.0.31', 'refs/tags/2.0.31']) {
    assert.throws(() => validateReleaseVersions({
      tag,
      packageVersion: '2.0.31',
      manifestVersion: '2.0.31',
    }), /Invalid or missing release tag/);
  }
});
