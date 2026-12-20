import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = fileURLToPath(new URL('./summarize-vitest-results.mjs', import.meta.url));

test('reports every test, retains failed timings, and summarizes the slowest cases', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'claudian-vitest-report-'));
  try {
    const input = path.join(directory, 'vitest.json');
    const output = path.join(directory, 'timings');
    const summary = path.join(directory, 'summary.md');
    await writeFile(input, JSON.stringify({
      numPassedTests: 1, numFailedTests: 1, numPendingTests: 1, numFailedTestSuites: 2,
      testResults: [{
        name: path.join(root, 'tests/integration/recovery.test.ts'),
        startTime: 1000, endTime: 32000, status: 'failed',
        assertionResults: [
          { fullName: 'recovery skipped', status: 'skipped', duration: null },
          { fullName: 'recovery immediate', status: 'passed', duration: 0 },
          { fullName: 'recovery <target> | restart', status: 'failed', duration: 30001,
            failureMessages: ['\n\x1b[31mExpected <a> | [link](url)\x1b[0m\r\nprivate assertion payload'] },
        ],
      }, {
        name: path.join(root, 'tests/integration/load-error.test.ts'),
        startTime: 0, endTime: 0, status: 'failed',
        assertionResults: [], message: 'private module-load failure',
      }],
    }));
    const result = spawnSync(process.execPath, [script, input, output], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(path.join(output, 'timings.json'), 'utf8')), {
      passed: 1, failed: 1, skipped: 1, failedSuites: 2,
      suiteCount: 2,
      execution: null,
      runtimeErrors: null,
      suites: [
        { file: 'tests/integration/recovery.test.ts', status: 'failed', startTime: 1000, endTime: 32000, durationMs: 31000 },
        { file: 'tests/integration/load-error.test.ts', status: 'failed', startTime: null, endTime: null, durationMs: null },
      ],
      tests: [
        { file: 'tests/integration/recovery.test.ts', name: 'recovery <target> | restart', status: 'failed', durationMs: 30001 },
        { file: 'tests/integration/recovery.test.ts', name: 'recovery immediate', status: 'passed', durationMs: 0 },
        { file: 'tests/integration/recovery.test.ts', name: 'recovery skipped', status: 'skipped', durationMs: null },
      ],
    });
    const markdown = await readFile(path.join(output, 'slowest-tests.md'), 'utf8');
    assert.match(markdown, /1 passed, 1 failed, 1 skipped/);
    assert.match(markdown, /Failed suites: 2/);
    assert.match(markdown, /31000 \| failed \| tests\/integration\/recovery/);
    assert.match(markdown, /30001 \| failed \|.*recovery &lt;target&gt; &#124; restart/);
    assert.doesNotMatch(markdown, /recovery skipped|Expected|private assertion payload/);
    const actions = await readFile(summary, 'utf8');
    assert.ok(actions.endsWith(markdown));
    assert.ok(actions.includes(String.raw`Expected &lt;a&gt; &#124; \[link\](url)`));
    assert.doesNotMatch(actions, /\x1b|private assertion payload|private module-load failure/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('shows up to eight fast failures before the slowest tests in Actions', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'claudian-vitest-report-'));
  try {
    const input = path.join(directory, 'vitest.json');
    const output = path.join(directory, 'timings');
    const summary = path.join(directory, 'summary.md');
    await writeFile(input, JSON.stringify({
      numPassedTests: 20, numFailedTests: 9, numPendingTests: 0,
      testResults: [{
        name: path.join(root, 'tests/unit/example.test.ts'),
        status: 'failed',
        assertionResults: [
          ...Array.from({ length: 20 }, (_, i) => ({ fullName: `slow ${i}`, status: 'passed', duration: 100 })),
          ...Array.from({ length: 9 }, (_, i) => ({
            fullName: `nested fast ${i}`, status: 'failed', duration: 1,
            failureMessages: i === 0 ? [`Mismatch ${'x'.repeat(500)}`] : [],
          })),
        ],
      }],
    }));
    const result = spawnSync(process.execPath, [script, input, output], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(result.status, 0, result.stderr);
    const actions = await readFile(summary, 'utf8');
    const [failures, timings] = actions.split('## Vitest timings');
    assert.match(failures, /## Failed tests/);
    assert.match(failures, /tests\/unit\/example\.test\.ts \| nested fast 0 \| Mismatch x{1,200}…/);
    assert.equal(failures.match(/nested fast/g).length, 8);
    assert.match(failures, /1 more/);
    assert.doesNotMatch(timings, /nested fast/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('bounds the summary while retaining timings for all tests', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'claudian-vitest-report-'));
  try {
    const input = path.join(directory, 'vitest.json');
    const output = path.join(directory, 'timings');
    const summary = path.join(directory, 'summary.md');
    await writeFile(input, JSON.stringify({
      numPassedTests: 25, numFailedTests: 0, numPendingTests: 0, numFailedTestSuites: 0,
      testResults: [{
        name: path.join(root, 'tests/unit/example.test.ts'),
        assertionResults: Array.from({ length: 25 }, (_, index) => ({
          fullName: `case ${index}`, status: 'passed', duration: index,
        })),
      }],
    }));
    const result = spawnSync(process.execPath, [script, input, output], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(output, 'timings.json'), 'utf8'));
    assert.equal(report.tests.length, 25);
    const markdown = await readFile(path.join(output, 'slowest-tests.md'), 'utf8');
    assert.equal(await readFile(summary, 'utf8'), markdown);
    assert.equal(markdown.split('Slowest 20 completed tests.')[1].split('\n').filter(line => /^\| \d/.test(line)).length, 20);
    assert.match(markdown, /\| 24 \| passed \|.*case 24/);
    assert.doesNotMatch(markdown, /case 4\s*\|/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('real Vitest execution records resolved workers and environment alongside suite timings', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'claudian-vitest-metadata-'));
  try {
    const input = path.join(directory, 'vitest.json');
    const output = path.join(directory, 'timings');
    await writeFile(path.join(directory, 'example.test.js'), "test('example', () => expect(2 + 3).toBe(5));");
    const config = path.join(directory, 'vitest.config.mjs');
    await writeFile(config, `export default ${JSON.stringify({ root: directory, test: { globals: true, include: ['*.test.js'] } })};`);
    const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
    delete env.NODE_TEST_CONTEXT;
    const runVitest = () => spawnSync(process.execPath, [
      path.join(root, 'scripts/run-vitest.js'), '--config', config,
      '--maxWorkers=1', '--outputFile', input,
    ], { cwd: root, encoding: 'utf8', env });
    async function summarize() {
      const summary = spawnSync(process.execPath, [script, input, output], { cwd: root, encoding: 'utf8', env });
      assert.equal(summary.status, 0, summary.stderr);
      return JSON.parse(await readFile(path.join(output, 'timings.json'), 'utf8'));
    }
    const run = runVitest();
    assert.equal(run.status, 0, run.stderr);
    const report = await summarize();
    assert.equal(report.execution.maxWorkers, 1);
    assert.equal(report.runtimeErrors, 0);
    assert.equal(report.execution.nodeVersion, process.version);
    assert.equal(report.execution.platform, process.platform);
    assert.equal(report.execution.arch, process.arch);
    assert.equal(report.suiteCount, 1);
    assert.ok(report.suites[0].durationMs > 0);
    assert.equal(report.tests[0].name, 'example');
    assert.deepEqual(JSON.parse(await readFile(`${input}.progress.json`, 'utf8')).activeModules, []);
    // JSON alone can claim success despite an unhandled runtime error.
    await writeFile(path.join(directory, 'example.test.js'), `
      test('runtime error', async () => {
        Promise.reject(new Error('fixture rejection'));
        await new Promise(resolve => setImmediate(resolve));
      });
    `);
    const rejected = runVitest();
    assert.equal(rejected.status, 1, rejected.stderr);
    const failedReport = await summarize();
    assert.equal(failedReport.execution.unhandledErrors, 1);
    assert.equal(failedReport.runtimeErrors, 1);
    assert.match(await readFile(path.join(output, 'slowest-tests.md'), 'utf8'), /Unhandled runtime errors: 1\./);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test('real skipped and load-error suites have no measured execution duration', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'claudian-vitest-unexecuted-'));
  try {
    const input = path.join(directory, 'vitest.json');
    const output = path.join(directory, 'timings');
    await writeFile(path.join(directory, 'skipped.test.js'), "test.skip('skipped', () => {});");
    await writeFile(path.join(directory, 'load-error.test.js'), "throw new Error('fixture load error');");
    const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
    delete env.NODE_TEST_CONTEXT;
    const config = path.join(directory, 'vitest.config.mjs');
    await writeFile(config, `export default ${JSON.stringify({ root: directory, test: { globals: true, include: ['*.test.js'] } })};`);
    const run = spawnSync(process.execPath, [
      path.join(root, 'scripts/run-vitest.js'), '--config', config,
      '--maxWorkers=1', '--outputFile', input,
    ], { cwd: root, encoding: 'utf8', env });
    assert.equal(run.status, 1, run.stderr);
    const summary = spawnSync(process.execPath, [script, input, output], { cwd: root, encoding: 'utf8', env });
    assert.equal(summary.status, 0, summary.stderr);
    const report = JSON.parse(await readFile(path.join(output, 'timings.json'), 'utf8'));
    assert.equal(report.failedSuites, 1);
    assert.equal(report.skipped, 1);
    assert.equal(report.suiteCount, 2);
    for (const suite of report.suites) {
      assert.equal(suite.durationMs, null);
      assert.equal(suite.startTime, null);
      assert.equal(suite.endTime, null);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('interrupted Vitest execution identifies the active module and reports the termination signal when available', async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'claudian-vitest-interrupted-')));
  try {
    const input = path.join(directory, 'vitest.json');
    const fixture = path.join(directory, 'interrupted.test.js');
    // vmThreads shares the Vitest process, so interrupting it bypasses reporter teardown.
    await writeFile(fixture, "test('interrupted', () => process.kill(process.pid, 'SIGKILL'));");
    const config = path.join(directory, 'vitest.config.mjs');
    await writeFile(config, `export default ${JSON.stringify({ root: directory, test: { globals: true, pool: 'vmThreads', include: ['*.test.js'] } })};`);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const interrupted = spawnSync(process.execPath, [
      path.join(root, 'scripts/run-vitest.js'), '--config', config,
      '--maxWorkers=1', '--outputFile', input,
    ], { cwd: directory, env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(interrupted.status, 1, interrupted.stderr);
    // Windows reports a numeric exit code for forced termination.
    if (process.platform !== 'win32') assert.match(interrupted.stderr, /SIGKILL/);
    const progress = JSON.parse(await readFile(`${input}.progress.json`, 'utf8'));
    assert.equal(progress.activeModules.length, 1);
    assert.equal(path.normalize(progress.activeModules[0]), path.normalize(fixture));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
