// @test-ci {"inputs":["src/i18n/locales/**/*.json","src/i18n/i18n.ts","src/i18n/constants.ts","src/features/chat/rendering/widgets/widgetChart.ts","src/features/chat/rendering/widgets/widgetComponents.ts"]}
const actualModule0 = await import('node:zlib');
import { builtinModules, createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { build, stop } from 'esbuild';

import type * as I18n from '@/i18n/i18n';

import * as compressedStaticAssetsHelpers from '../../../scripts/compressedStaticAssets.js';
import * as desktopRuntimeAliasHelpers from '../../../scripts/desktopRuntimeAliases.js';


const { createCompressedStaticAssetsPlugin, readWidgetLibraries } = compressedStaticAssetsHelpers;
const { createDesktopRuntimeAliases, createDesktopRuntimeDefines } = desktopRuntimeAliasHelpers;

describe('Desktop dependency envelope', () => {
  afterAll(() => stop());

  it('round-trips every locale through one compressed production catalog', async () => {
    const root = path.resolve(__dirname, '../../..');
    const localeDirectory = path.join(root, 'src/i18n/locales');
    const localeFiles = readdirSync(localeDirectory).filter(file => file.endsWith('.json')).sort();
    const result = await build({
      absWorkingDir: root,
      bundle: true,
      charset: 'utf8',
      external: ['node:zlib'],
      format: 'cjs',
      metafile: true,
      minify: true,
      plugins: [createCompressedStaticAssetsPlugin()],
      stdin: {
        contents: [
          ...localeFiles.map((file, index) => `import locale${index} from './src/i18n/locales/${file}';`),
          `module.exports = [${localeFiles.map((_, index) => `locale${index}`).join(',')}];`,
        ].join('\n'),
        resolveDir: root,
      },
      target: 'es2022',
      write: false,
    });
    expect(result.outputFiles).toHaveLength(1);
    expect(Object.keys(result.metafile.inputs).filter(input => input.includes('compressed-locale-catalog')))
      .toEqual(['compressed-locale-catalog:all']);
    const output = result.outputFiles[0].text;
    const module = { exports: [] as unknown[] };
    const decompressed: unknown[] = [];
    const zlib = actualModule0;
    Function('module', 'exports', 'require', output)(module, module.exports, (id: string) => id === 'node:zlib' ? {
      ...zlib,
      brotliDecompressSync: (input: Buffer) => {
        const bytes = zlib.brotliDecompressSync(input);
        decompressed.push(JSON.parse(bytes.toString('utf8')));
        return bytes;
      },
    } : require(id));
    expect(decompressed).toEqual(localeFiles.map(file => JSON.parse(readFileSync(path.join(localeDirectory, file), 'utf8'))));
    expect(module.exports).toEqual(localeFiles.map(file => JSON.parse(readFileSync(path.join(localeDirectory, file), 'utf8'))));
  });

  it('decodes no dictionary at load and never English for a complete non-English locale', async () => {
    const root = path.resolve(__dirname, '../../..');
    const result = await build({
      absWorkingDir: root,
      bundle: true,
      charset: 'utf8',
      external: ['node:zlib'],
      format: 'cjs',
      minify: true,
      plugins: [createCompressedStaticAssetsPlugin()],
      stdin: { contents: "module.exports = require('./src/i18n/i18n.ts');", resolveDir: root },
      target: 'es2022',
      write: false,
    });
    const zlib = actualModule0;
    let decodes = 0;
    const module = { exports: {} as typeof I18n };
    Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, (id: string) => id === 'node:zlib' ? {
      ...zlib,
      brotliDecompressSync: (input: Buffer) => {
        decodes += 1;
        return zlib.brotliDecompressSync(input);
      },
    } : require(id));
    const i18n = module.exports;
    expect(decodes).toBe(0);

    expect(i18n.setLocale('de')).toBe(true);
    expect(i18n.t('common.delete')).toBe('Löschen');
    expect(decodes).toBe(1);

    expect(i18n.setLocale('en')).toBe(true);
    expect(i18n.t('common.delete')).toBe('Delete');
    expect(decodes).toBe(2);
  });

  it('embeds each widget library compressed, decoding it once on first use', async () => {
    const root = path.resolve(__dirname, '../../..');
    const result = await build({
      absWorkingDir: root,
      bundle: true,
      charset: 'utf8',
      external: ['node:zlib'],
      format: 'cjs',
      minify: true,
      plugins: [createCompressedStaticAssetsPlugin()],
      stdin: { contents: "module.exports = require('claudian:widget-libraries');", resolveDir: root },
      target: 'es2022',
      write: false,
    });
    const { chartjs: source, components } = readWidgetLibraries(root);
    const output = result.outputFiles[0].text;
    expect(output).not.toContain('Chart.js v4');
    const zlib = actualModule0;
    let decodes = 0;
    const module = { exports: {} as { widgetLibraryNames: string[]; loadWidgetLibrary: (name: string) => string } };
    Function('module', 'exports', 'require', output)(module, module.exports, (id: string) => id === 'node:zlib' ? {
      ...zlib,
      brotliDecompressSync: (input: Buffer) => {
        decodes += 1;
        return zlib.brotliDecompressSync(input);
      },
    } : require(id));
    expect(decodes).toBe(0);
    expect(module.exports.loadWidgetLibrary('chartjs')).toBe(source);
    expect(module.exports.loadWidgetLibrary('chartjs')).toBe(source);
    expect(decodes).toBe(1);
    expect(module.exports.widgetLibraryNames).toEqual(['chartjs']);
    expect(module.exports.loadWidgetLibrary('components')).toBe(components);
    expect(decodes).toBe(2);
    expect(source.startsWith('/*!\n * Chart.js v4')).toBe(true);
    expect(source).not.toContain('sourceMappingURL');
    expect(() => module.exports.loadWidgetLibrary('d3')).toThrow('Unknown widget library: d3');
  });

  it('resolves desktop WebSocket and a single Markdown parser entry', () => {
    const aliases = createDesktopRuntimeAliases();
    expect(aliases.ws).toBe(require.resolve('ws'));
    expect(aliases['@lezer/markdown']).toBe(path.join(path.dirname(require.resolve('@lezer/markdown')), 'index.js'));
  });

  it('bundles desktop WebSocket without probing its optional native peers', async () => {
    const result = await build({
      absWorkingDir: path.resolve(__dirname, '../../..'),
      alias: createDesktopRuntimeAliases(),
      bundle: true,
      define: createDesktopRuntimeDefines(),
      external: [...builtinModules, 'node:*'],
      format: 'cjs',
      logLevel: 'silent',
      stdin: { contents: "module.exports = require('ws');", resolveDir: path.resolve(__dirname, '../../..') },
      target: 'es2022',
      write: false,
    });
    const requested: string[] = [];
    const module = {
      exports: {} as { Sender: { frame(data: Buffer, options: Record<string, unknown>): Buffer[] } },
    };
    Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, (id: string) => {
      requested.push(id);
      // A runtime without `buffer.isUtf8` is where ws would fall back to probing `utf-8-validate`.
      return id === 'buffer' ? { ...require('buffer'), isUtf8: undefined } : require(id);
    });
    expect(requested).toContain('http');
    expect(requested).not.toContain('bufferutil');
    expect(requested).not.toContain('utf-8-validate');

    // Frames above ws's native-peer threshold still mask through the JavaScript fallback.
    const payload = Buffer.from(Array.from({ length: 64 }, (_, index) => index));
    const maskKey = [0x12, 0x34, 0x56, 0x78];
    const [, masked] = module.exports.Sender.frame(Buffer.from(payload), {
      fin: true,
      generateMask: () => {},
      mask: true,
      maskBuffer: Buffer.from(maskKey),
      opcode: 2,
      readOnly: false,
      rsv1: false,
    });
    expect(masked).toEqual(Buffer.from(payload.map((byte, index) => byte ^ maskKey[index % 4])));
  });
});
