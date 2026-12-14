const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { getTestDeclarations, scriptTests } = require('./testSuites.cjs');

const root = path.join(__dirname, '..');

function run(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
  });

  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function parseSelection(flag, value, allowed) {
  const selection = JSON.parse(value);
  if (selection === null) return allowed;
  const valid = file => allowed
    ? allowed.includes(file)
    : typeof file === 'string' && /^tests\/(?:unit|integration)\/[^\\]*\.test\.ts$/.test(file) && !file.split('/').includes('..');
  if (!Array.isArray(selection) || !selection.every(valid)) {
    throw new Error(`Invalid test selection for ${flag}`);
  }
  return selection;
}

const args = process.argv.slice(2);
const crossPlatform = args[0] === '--cross-platform';
if (crossPlatform) args.shift();
const tests = crossPlatform ? getTestDeclarations().crossPlatformTests : null;
let selectedTests = tests;
let selectedScripts = crossPlatform ? [] : scriptTests;
while (args[0] === '--selection' || args[0] === '--script-selection') {
  const [flag, value] = args.splice(0, 2);
  if (flag === '--selection') selectedTests = parseSelection(flag, value, tests);
  else if (crossPlatform) throw new Error('Cross-platform runs do not include script tests');
  else selectedScripts = parseSelection(flag, value, scriptTests);
}

if (crossPlatform && !args.some(arg => arg === '--maxWorkers' || arg.startsWith('--maxWorkers='))) {
  args.unshift('--maxWorkers=1');
}
if (selectedTests === null || selectedTests.length > 0) {
  run([path.join(__dirname, 'run-vitest.js'), ...args, ...(selectedTests ?? [])]);
}
if (selectedScripts.length > 0) run(['--test', ...selectedScripts.map(file => path.join(root, file))]);
