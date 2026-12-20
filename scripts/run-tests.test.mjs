import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Exercise the real runner in an isolated checkout with observable child programs.
test('the runner executes only selected Vitest and script suites, and handles empty selections', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'claudian-test-runner-'));
  try {
    mkdirSync(path.join(root, 'scripts'));
    for (const file of ['run-tests.js', 'testSuites.cjs', 'testDeclarations.cjs']) copyFileSync(`scripts/${file}`, path.join(root, 'scripts', file));
    writeFileSync(path.join(root, 'scripts/run-vitest.js'), `require('node:fs').writeFileSync('vitest-args.json', JSON.stringify(process.argv.slice(2)));`);
    const script = 'scripts/summarize-vitest-results.test.mjs';
    const scriptSelection = JSON.stringify([script]);
    writeFileSync(path.join(root, script), `import { writeFileSync } from 'node:fs'; writeFileSync('script-ran', 'yes');`);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = (...args) => execFileSync(process.execPath, ['scripts/run-tests.js', ...args], { cwd: root, stdio: 'pipe', env });
    // Explicit selections don't need the CI declarations in unrelated suites.
    mkdirSync(path.join(root, 'tests/unit'), { recursive: true });
    const unrelated = path.join(root, 'tests/unit/unrelated.test.ts');
    writeFileSync(unrelated, '// @test-ci invalid\n');
    const selected = ['tests/unit/example.test.ts'];
    // Exercise JSON argument forwarding through the package script on Windows too.
    copyFileSync('package.json', path.join(root, 'package.json'));
    execFileSync('bun', ['run', 'test', '--selection', JSON.stringify(selected), '--script-selection', scriptSelection],
      { cwd: root, stdio: 'pipe', env });
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'vitest-args.json'))), [...selected]);
    assert.equal(readFileSync(path.join(root, 'script-ran'), 'utf8'), 'yes');
    writeFileSync(unrelated, '');
    rmSync(path.join(root, 'vitest-args.json'));
    rmSync(path.join(root, 'script-ran'));
    run('--selection', '[]', '--script-selection', '[]');
    assert.throws(() => readFileSync(path.join(root, 'vitest-args.json')), { code: 'ENOENT' });
    assert.throws(() => readFileSync(path.join(root, 'script-ran')), { code: 'ENOENT' });
    const nativeTest = 'tests/integration/core/process/ManagedStdioProcess.test.ts';
    const otherNative = 'tests/unit/other.test.ts';
    mkdirSync(path.dirname(path.join(root, nativeTest)), { recursive: true });
    for (const file of [nativeTest, otherNative]) writeFileSync(path.join(root, file), '// @test-ci {"native":true}\n');
    const native = (...args) => run('--cross-platform', ...args);
    native('--selection', '[]');
    assert.throws(() => readFileSync(path.join(root, 'vitest-args.json')), { code: 'ENOENT' });
    assert.throws(() => native('--selection', '["tests/unit/unrelated.test.ts"]'), /Invalid test selection/);
    for (const [args, expected] of [
      [[], ['--maxWorkers=1', nativeTest, otherNative]],
      [['--selection', 'null'], ['--maxWorkers=1', nativeTest, otherNative]],
      [['--selection', JSON.stringify([nativeTest]), '--maxWorkers=2'], ['--maxWorkers=2', nativeTest]],
      [['--selection', JSON.stringify([nativeTest]), '--maxWorkers', '4'], ['--maxWorkers', '4', nativeTest]],
    ]) {
      native(...args);
      assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'vitest-args.json'))), expected);
      rmSync(path.join(root, 'vitest-args.json'));
    }
    assert.throws(() => readFileSync(path.join(root, 'script-ran')), { code: 'ENOENT' });
    assert.throws(() => run('--selection', '[]', '--script-selection', '["scripts/unknown.mjs"]'), /Invalid test selection/);

    // CI runs script checks alone, while local runs normally execute Vitest first.
    writeFileSync(path.join(root, script), "throw new Error('fixture script failure');");
    for (const files of [[], selected]) {
      assert.throws(() => run('--selection', JSON.stringify(files), '--script-selection', scriptSelection), error => {
        assert.equal(error.status, 1);
        assert.match(`${error.stdout}\n${error.stderr}`, /fixture script failure/);
        return true;
      });
      if (files.length) assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'vitest-args.json'))), files);
      else assert.throws(() => readFileSync(path.join(root, 'vitest-args.json')), { code: 'ENOENT' });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('full Vitest shards cover every suite once and propagate failures from either shard', () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'claudian-sharded-tests-')));
  try {
    mkdirSync(path.join(root, 'scripts'));
    mkdirSync(path.join(root, 'tests/unit'), { recursive: true });
    for (const file of ['run-tests.js', 'testSuites.cjs', 'testDeclarations.cjs']) copyFileSync(`scripts/${file}`, path.join(root, 'scripts', file));
    writeFileSync(path.join(root, 'scripts/run-vitest.js'), `require(${JSON.stringify(path.resolve('scripts/run-vitest.js'))});`);
    writeFileSync(path.join(root, 'vitest.config.mjs'), `export default { test: { globals: true, maxWorkers: 1, include: ['tests/unit/**/*.test.ts'] } };`);
    const script = 'scripts/summarize-vitest-results.test.mjs';
    writeFileSync(path.join(root, script), `import { appendFileSync } from 'node:fs'; appendFileSync('script-runs', 'ran\\n');`);
    const names = ['alpha', 'beta', 'gamma', 'delta'];
    const sources = names.map(name => path.join(root, 'tests/unit', `${name}.test.ts`));
    sources.forEach((source, index) => writeFileSync(source, `test('${names[index]}', () => expect(true).toBe(true));`));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = (shard, scripts = []) => {
      const output = path.join(root, `shard-${shard}.json`);
      const result = spawnSync(process.execPath, [
        'scripts/run-tests.js', '--script-selection', JSON.stringify(scripts),
        '--maxWorkers=1', `--shard=${shard}/2`, '--reporter=json', `--outputFile=${output}`,
      ], { cwd: root, encoding: 'utf8', env });
      return { result, report: JSON.parse(readFileSync(output, 'utf8')) };
    };
    const first = run(1, [script]);
    const second = run(2);
    assert.equal(first.result.status, 0, first.result.stderr);
    assert.equal(second.result.status, 0, second.result.stderr);
    const firstFiles = first.report.testResults.map(suite => suite.name);
    const secondFiles = second.report.testResults.map(suite => suite.name);
    assert.equal(firstFiles.some(file => secondFiles.includes(file)), false);
    assert.deepEqual([...firstFiles, ...secondFiles].sort(), sources.map(source => source.split(path.sep).join('/')).sort());
    assert.equal(readFileSync(path.join(root, 'script-runs'), 'utf8'), 'ran\n');
    for (const [index, files] of [firstFiles, secondFiles].entries()) {
      const source = files[0];
      const original = readFileSync(source, 'utf8');
      writeFileSync(source, "test('failure reaches the gate', () => expect(true).toBe(false));");
      const failed = run(index + 1);
      assert.notEqual(failed.result.status, 0);
      assert.equal(failed.report.numFailedTests, 1);
      writeFileSync(source, original);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
