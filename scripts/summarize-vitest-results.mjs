import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  throw new Error('Usage: node scripts/summarize-vitest-results.mjs <vitest.json> <output-directory>');
}

const results = JSON.parse(await readFile(input, 'utf8'));
const suiteFile = suite => path.relative(process.cwd(), suite.name).split(path.sep).join('/');
const tests = results.testResults.flatMap(suite => suite.assertionResults.map(test => ({
  file: suiteFile(suite),
  name: test.fullName,
  status: test.status,
  durationMs: Number.isFinite(test.duration) ? test.duration : null,
}))).sort((left, right) => (
  (right.durationMs ?? -1) - (left.durationMs ?? -1)
  || left.file.localeCompare(right.file)
  || left.name.localeCompare(right.name)
));
const suites = results.testResults.map(suite => {
  // Skipped and collection-error files have no measured test execution interval.
  const executed = suite.status !== 'skipped' && suite.assertionResults.some(test => !['skipped', 'pending', 'todo'].includes(test.status));
  const startTime = executed && Number.isFinite(suite.startTime) && suite.startTime > 0 ? suite.startTime : null;
  const endTime = startTime !== null && Number.isFinite(suite.endTime) && suite.endTime >= startTime
    ? suite.endTime : null;
  return {
    file: suiteFile(suite),
    status: suite.status,
    startTime,
    endTime,
    durationMs: endTime === null ? null : endTime - startTime,
  };
}).sort((left, right) => (right.durationMs ?? -1) - (left.durationMs ?? -1)
  || left.file.localeCompare(right.file));
let execution = null;
try {
  execution = JSON.parse(await readFile(`${input}.metadata.json`, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const report = {
  passed: results.numPassedTests,
  failed: results.numFailedTests,
  skipped: results.numPendingTests,
  failedSuites: suites.filter(suite => suite.status === 'failed').length,
  runtimeErrors: execution?.unhandledErrors ?? null,
  suiteCount: suites.length,
  execution,
  suites,
  tests,
};
const cell = value => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('|', '&#124;').replace(/[\r\n]+/g, ' ');

// Keep assertion details out of the uploaded timing artifacts.
function failureSummary() {
  const failures = results.testResults.flatMap(suite => suite.assertionResults
    .filter(test => test.status === 'failed')
    .map(test => ({ suite, test })));
  if (!failures.length) return '';

  const failureCell = value => cell(value).replace(/[\\`*_~[\]]/g, '\\$&');
  const rows = failures.slice(0, 8).map(({ suite, test }) => {
    const message = stripVTControlCharacters(test.failureMessages?.[0] ?? '').trim().split(/[\r\n]/, 1)[0];
    const preview = message.length > 200 ? `${message.slice(0, 200)}…` : message;
    return `| ${failureCell(suiteFile(suite))} | ${failureCell(test.fullName)} | ${failureCell(preview)} |`;
  });
  const remaining = failures.length - rows.length;
  return [
    '## Failed tests',
    '',
    '| File | Test | First error line |',
    '| --- | --- | --- |',
    ...rows,
    '',
    ...(remaining > 0 ? [`See the job log for ${remaining} more.`, ''] : []),
    '',
  ].join('\n');
}

const summary = [
  '## Vitest timings',
  '',
  `${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped.`,
  `Failed suites: ${report.failedSuites} (including failures before test execution).`,
  `Unhandled runtime errors: ${report.runtimeErrors ?? 'not recorded'}.`,
  '',
  `${report.suiteCount} selected suites. Suite execution durations exclude imports and worker startup; concurrent durations overlap.`,
  ...(execution ? [`Node ${execution.nodeVersion}; ${execution.platform}/${execution.arch}; max workers ${execution.maxWorkers}.`] : []),
  '',
  'Slowest 20 suites. All timings are in the uploaded timing artifact.',
  '',
  '| Duration (ms) | Status | File |',
  '| ---: | --- | --- |',
  ...suites.filter(suite => suite.durationMs !== null).slice(0, 20).map(suite => (
    `| ${suite.durationMs} | ${cell(suite.status)} | ${cell(suite.file)} |`
  )),
  '',
  'Slowest 20 completed tests.',
  '',
  '| Duration (ms) | Status | File | Test |',
  '| ---: | --- | --- | --- |',
  ...tests.filter(test => test.durationMs !== null).slice(0, 20).map(test => (
    `| ${test.durationMs} | ${cell(test.status)} | ${cell(test.file)} | ${cell(test.name)} |`
  )),
  '',
].join('\n');

await mkdir(output, { recursive: true });
await writeFile(path.join(output, 'timings.json'), `${JSON.stringify(report, null, 2)}\n`);
await writeFile(path.join(output, 'slowest-tests.md'), summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, failureSummary() + summary);
