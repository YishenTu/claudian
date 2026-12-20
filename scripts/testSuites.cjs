const path = require('node:path');
const { readTestDeclarations } = require('./testDeclarations.cjs');

let declarations;
function getTestDeclarations() {
  declarations ??= readTestDeclarations(path.resolve(__dirname, '..'));
  return declarations;
}

const scriptTests = [
  'scripts/check-architecture-boundaries.test.mjs',
  'scripts/check-eslint-config.test.mjs',
  'scripts/check-lockfiles.test.mjs',
  'scripts/check-open-handles.test.mjs',
  'scripts/check-release-version.test.mjs',
  'scripts/release.test.mjs',
  'scripts/check-startup-performance.test.mjs',
  'scripts/runtimeDependencyParity.test.mjs',
  'scripts/summarize-vitest-results.test.mjs',
  'scripts/ciTestSelection.test.mjs',
  'scripts/testDeclarations.test.mjs',
  'scripts/run-tests.test.mjs',
  'scripts/run-mutation.test.mjs',
];

module.exports = { getTestDeclarations, scriptTests };
