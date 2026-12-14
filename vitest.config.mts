import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vitest/config';

const { readWidgetLibraries, widgetLibraryNames } = createRequire(import.meta.url)('./scripts/compressedStaticAssets.js') as {
  widgetLibraryNames: string[];
  readWidgetLibraries: (root?: string) => Record<string, string>;
};
const widgetLibrariesModule = '\0claudian:widget-libraries';
/** The production library sources, uncompressed: the build plugin's compression is covered by the build tests. */
const widgetLibrariesPlugin: Plugin = {
  name: 'claudian-widget-libraries',
  resolveId: id => (id === 'claudian:widget-libraries' ? widgetLibrariesModule : null),
  load: id => (id === widgetLibrariesModule
    ? [
      `const libraries = ${JSON.stringify(readWidgetLibraries())};`,
      `export const widgetLibraryNames = Object.freeze(${JSON.stringify(widgetLibraryNames)});`,
      'export function loadWidgetLibrary(name) {',
      '  if (!(name in libraries)) throw new Error(`Unknown widget library: ${name}`);',
      '  return libraries[name];',
      '}',
    ].join('\n')
    : null),
};

const parallelism = availableParallelism?.() ?? cpus().length;
const maxWorkers = Math.max(1, Math.floor(parallelism / 2));
// A native test can probe, launch and dispose more than one process. Bound hangs
// outside those operations so the runner doesn't race their own deadlines.
const hangTimeout = 45_000;
const testFiles = ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'];
const processFiles = [
  // Worker threads cannot change process.umask.
  'tests/integration/app/storage/JSONCommitDurability.test.ts',
  // Worker threads cannot process.chdir; drive-relative Windows paths resolve against the working directory's drive.
  'tests/unit/core/storage/pathContainment.test.ts',
  // Keep createRequire and the production loader on the same CommonJS cache.
  'tests/unit/i18n/i18n.test.ts',
  // The structuredClone polyfill returns arrays in the native V8 realm.
  'tests/integration/features/chat/composer/PromptHistoryNavigation.dom.test.ts',
  // Pending native history I/O outlives a VM context's teardown.
  'tests/integration/providers/codex/execution/CodexExecutionBackend.protocol.test.ts',
  'tests/integration/providers/codex/execution/CodexExecutionBackend.test.ts',
];

for (const file of processFiles) {
  if (!existsSync(resolve(file))) throw new Error(`Missing process-pool test: ${file}`);
}

export default defineConfig({
  plugins: [widgetLibrariesPlugin],
  // Preserve assignment fields, including declarations inherited from a base class.
  oxc: {
    target: 'esnext',
    assumptions: { setPublicClassFields: true },
    typescript: { removeClassFieldsWithoutInitializer: true },
  },
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${resolve('src')}/` },
      { find: /^@test\//, replacement: `${resolve('tests')}/` },
      { find: /^obsidian$/, replacement: resolve('tests/__mocks__/obsidian.ts') },
      { find: /^@anthropic-ai\/claude-agent-sdk(?:\/core)?$/, replacement: resolve('tests/__mocks__/claude-agent-sdk.ts') },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    maxWorkers,
    testTimeout: hangTimeout,
    hookTimeout: hangTimeout,
    execArgv: [`--localstorage-file=${join(tmpdir(), 'claudian-localstorage')}`],
    // Preserve mock history and hook registration order.
    clearMocks: false,
    sequence: { hooks: 'list' },
    taskTitleValueFormatTruncate: 0,
    setupFiles: ['tests/setupWindow.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
      reportsDirectory: 'coverage',
      reporter: ['text', 'lcov', 'json', 'clover'],
    },
    // Vite merges inherited include arrays; each pool must own disjoint globs.
    include: [],
    projects: [
      { extends: true, test: { name: 'process', pool: 'forks', include: processFiles } },
      {
        extends: true,
        test: {
          name: 'suite',
          // Reuse workers while retaining a fresh VM context/module graph per file.
          pool: 'vmThreads',
          include: testFiles,
          exclude: processFiles,
        },
      },
    ],
  },
});
