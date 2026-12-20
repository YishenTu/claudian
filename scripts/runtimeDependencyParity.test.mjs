import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import {
  bundleCriticalRuntimeDependencies,
  inspectRuntimeDependencyParity,
  parseBunLock,
} from './runtimeDependencyParity.mjs';

test('bundle-critical runtime dependencies require exact manifest and lock agreement', () => {
  assert.deepEqual(bundleCriticalRuntimeDependencies, [
    '@anthropic-ai/claude-agent-sdk',
    'chart.js',
  ]);
  const packageJson = {
    dependencies: {
      '@anthropic-ai/claude-agent-sdk': '0.3.226',
      'chart.js': '4.6.3',
    },
  };
  const bunLock = {
    workspaces: {
      '': { dependencies: { ...packageJson.dependencies } },
    },
    packages: {
      '@anthropic-ai/claude-agent-sdk': ['@anthropic-ai/claude-agent-sdk@0.3.226'],
      'chart.js': ['chart.js@4.6.3'],
    },
  };

  assert.deepEqual(inspectRuntimeDependencyParity({ bunLock, packageJson }), []);

  const rangedManifest = structuredClone(packageJson);
  rangedManifest.dependencies['@anthropic-ai/claude-agent-sdk'] = '^0.3.220';
  assert.deepEqual(
    inspectRuntimeDependencyParity({ bunLock, packageJson: rangedManifest }),
    [{
      actual: '^0.3.220',
      dependency: '@anthropic-ai/claude-agent-sdk',
      expected: 'an exact version',
      source: 'package.json',
    }],
  );

  // An embedded widget library is copied into main.js as installed, so its pin must be exact too.
  const rangedLibrary = structuredClone(packageJson);
  rangedLibrary.dependencies['chart.js'] = '^4.6.3';
  assert.deepEqual(
    inspectRuntimeDependencyParity({ bunLock, packageJson: rangedLibrary }),
    [{ actual: '^4.6.3', dependency: 'chart.js', expected: 'an exact version', source: 'package.json' }],
  );

  const staleManifest = structuredClone(bunLock);
  staleManifest.workspaces[''].dependencies['chart.js'] = '4.6.2';
  assert.deepEqual(inspectRuntimeDependencyParity({ bunLock: staleManifest, packageJson }), [
    { actual: '4.6.2', dependency: 'chart.js', expected: '4.6.3', source: 'bun.lock manifest' },
  ]);

  const staleBunLock = structuredClone(bunLock);
  staleBunLock.packages['@anthropic-ai/claude-agent-sdk'][0] = '@anthropic-ai/claude-agent-sdk@0.3.220';
  assert.deepEqual(
    inspectRuntimeDependencyParity({ bunLock: staleBunLock, packageJson }),
    [{
      actual: '0.3.220',
      dependency: '@anthropic-ai/claude-agent-sdk',
      expected: '0.3.226',
      source: 'bun.lock resolution',
    }],
  );
});

test('Bun lock parsing accepts the repository JSONC shape without weakening JSON validation', () => {
  assert.deepEqual(parseBunLock(`{
    "literal": "preserve ,} and escaped \\\"text\\\"",
    "workspaces": { "": { "dependencies": { "smol-toml": "1.7.1", }, }, },
    "packages": { "smol-toml": ["smol-toml@1.7.1",], },
  }`), {
    literal: 'preserve ,} and escaped "text"',
    workspaces: { '': { dependencies: { 'smol-toml': '1.7.1' } } },
    packages: { 'smol-toml': ['smol-toml@1.7.1'] },
  });
  const prototypeKey = '{"__proto__": {"packages": {}}, "constructor": "literal"}';
  assert.deepEqual(parseBunLock(prototypeKey), JSON.parse(prototypeKey));
  for (const invalid of [
    '{ "packages": /* unsupported */ {} }',
    '{ "packages": {} // unsupported\n}',
    '', '{', '{"packages":}', '{"packages":{} "other":1}', '{} trailing',
  ]) {
    assert.throws(() => parseBunLock(invalid), /bun\.lock is not valid JSONC/);
  }
});

test('production artifact entry rejects dependency drift before emitting main.js', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claudian-build-parity-'));
  try {
    fs.writeFileSync(path.join(fixtureRoot, 'package.json'), JSON.stringify({
      dependencies: {
        '@anthropic-ai/claude-agent-sdk': '0.3.226',
        'chart.js': '4.6.3',
      },
    }));
    fs.writeFileSync(path.join(fixtureRoot, 'bun.lock'), `{
      "workspaces": { "": { "dependencies": {
        "@anthropic-ai/claude-agent-sdk": "0.3.226",
        "chart.js": "4.6.3",
      }, }, },
      "packages": {
        "@anthropic-ai/claude-agent-sdk": ["@anthropic-ai/claude-agent-sdk@0.3.220"],
        "chart.js": ["chart.js@4.6.3"],
      },
    }`);

    const result = spawnSync(
      process.execPath,
      [path.join(process.cwd(), 'esbuild.config.mjs'), 'production'],
      {
        cwd: fixtureRoot,
        encoding: 'utf8',
        env: { ...process.env, OBSIDIAN_VAULT: '' },
      },
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Bundle-critical runtime dependency parity failed/);
    assert.match(result.stderr, /bun\.lock resolution: @anthropic-ai\/claude-agent-sdk/);
    assert.equal(fs.existsSync(path.join(fixtureRoot, 'main.js')), false);
  } finally {
    fs.rmSync(fixtureRoot, { force: true, recursive: true });
  }
});
