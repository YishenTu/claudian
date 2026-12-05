// @test-ci {"inputs":["src/main.ts","src/startupPrelude.ts","src/utils/electronCompat.ts","src/core/performance/StartupProfiler.ts"]}
import { builtinModules } from 'node:module';
import path from 'node:path';

import { build, stop } from 'esbuild';

import * as compressedStaticAssetsHelpers from '../../../scripts/compressedStaticAssets.js';
import * as desktopRuntimeAliasHelpers from '../../../scripts/desktopRuntimeAliases.js';

const { createCompressedStaticAssetsPlugin } = compressedStaticAssetsHelpers;
const { createDesktopRuntimeAliases, createDesktopRuntimeDefines } = desktopRuntimeAliasHelpers;

class StopEvaluation extends Error {}

describe('Plugin bundle evaluation order', () => {
  afterAll(() => stop());

  it('starts the startup profiler and patches events before any other bundled module loads a runtime dependency', async () => {
    const root = path.resolve(__dirname, '../../..');
    const result = await build({
      absWorkingDir: root,
      alias: createDesktopRuntimeAliases(),
      bundle: true,
      define: createDesktopRuntimeDefines(),
      entryPoints: ['src/main.ts'],
      external: [
        'obsidian',
        'electron',
        '@codemirror/*',
        '@lezer/common',
        '@lezer/highlight',
        '@lezer/lr',
        ...builtinModules,
        'node:*',
      ],
      format: 'cjs',
      logLevel: 'silent',
      plugins: [createCompressedStaticAssetsPlugin({ root })],
      target: 'es2022',
      write: false,
    });

    const steps: string[] = [];
    const original = (): void => {};
    const events = {
      get setMaxListeners() { return original; },
      set setMaxListeners(_patchedFunction: unknown) { steps.push('patch events'); },
    };
    // StartupProfiler's module-evaluation clock is its first `performance.now()` call.
    const now = vi.spyOn(performance, 'now').mockImplementation(() => {
      steps.push('read clock');
      return 0;
    });
    const module = { exports: {} };
    try {
      expect(() => Function('module', 'exports', 'require', result.outputFiles[0].text)(
        module,
        module.exports,
        (id: string) => {
          if (id === 'events') return events;
          // Every bundled module that reaches a runtime dependency surfaces here; stop at the first.
          steps.push('load dependency');
          throw new StopEvaluation(id);
        },
      )).toThrow(StopEvaluation);
    } finally {
      now.mockRestore();
    }
    expect(steps).toEqual(['read clock', 'patch events', 'load dependency']);
  });
});
