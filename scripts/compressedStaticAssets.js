const { readFileSync, readdirSync } = require('node:fs');
const { transformSync } = require('esbuild');
const path = require('node:path');
const {
  brotliCompressSync,
  constants: zlibConstants,
} = require('node:zlib');

const localeFilter = /[\\/]src[\\/]i18n[\\/]locales[\\/][^\\/]+\.json$/;
const localeCatalogSpecifier = 'claudian:compressed-locale-catalog';
const localeCatalogNamespace = 'compressed-locale-catalog';
const widgetLibrariesNamespace = 'widget-libraries';

/** Library sources a widget can request, as each frame receives them. */
const widgetLibraryFiles = {
  chartjs: ['chart.js', 'dist', 'chart.umd.min.js'],
};

function widgetLibraryPath(root, name) {
  return path.join(root, 'node_modules', ...widgetLibraryFiles[name]);
}

function widgetScriptPath(root, name) {
  return path.join(root, 'src/features/chat/rendering/widgets', name + '.ts');
}

function widgetScript(root, name, globalName) {
  return transformSync(readFileSync(widgetScriptPath(root, name), 'utf8'), {
    loader: 'ts', format: 'iife', target: 'es2022', minify: true, globalName,
  }).code;
}

/** Widget library sources without their source map comments, which point at files a frame cannot load. */
function readWidgetLibraries(root = process.cwd()) {
  const libraries = Object.fromEntries(Object.keys(widgetLibraryFiles).map(name => [
    name,
    readFileSync(widgetLibraryPath(root, name), 'utf8').replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, '\n'),
  ]));
  // The helper runs only in frames that requested Chart.js and shares its lazy, compressed payload.
  libraries.chartjs += '\n;' + widgetScript(root, 'widgetChart');
  // Internal bootstrap for every widget, never available as a user-declared library.
  libraries.components = widgetScript(root, 'widgetComponents', 'components');
  return libraries;
}

function compress(contents, mode) {
  return brotliCompressSync(contents, {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: mode,
      [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
    },
  }).toString('base64');
}

function createCompressedStaticAssetsPlugin({ root = process.cwd() } = {}) {
  const localeDirectory = path.join(root, 'src', 'i18n', 'locales');

  return {
    name: 'compressed-static-assets',
    setup(build) {
      build.onResolve({ filter: /^claudian:compressed-locale-catalog$/ }, () => ({
        namespace: localeCatalogNamespace,
        path: 'all',
      }));

      build.onLoad({ filter: /.*/, namespace: localeCatalogNamespace }, () => {
        const catalog = Object.fromEntries(
          readdirSync(localeDirectory)
            .filter(fileName => fileName.endsWith('.json'))
            .sort()
            .map(fileName => [
              path.basename(fileName, '.json'),
              compress(Buffer.from(JSON.stringify(JSON.parse(readFileSync(path.join(localeDirectory, fileName), 'utf8')))), zlibConstants.BROTLI_MODE_TEXT),
            ]),
        );
        return {
          contents: [
            'import { brotliDecompressSync } from "node:zlib";',
            `const compressedCatalog = ${JSON.stringify(catalog)};`,
            'export function loadCompressedLocale(locale) {',
            '  const compressed = compressedCatalog[locale];',
            '  if (!compressed) throw new Error(`Unsupported compressed locale: ${locale}`);',
            '  const bytes = brotliDecompressSync(Buffer.from(compressed, "base64"));',
            '  return JSON.parse(bytes.toString("utf8"));',
            '}',
          ].join('\n'),
          loader: 'js',
        };
      });

      // Widget libraries stay compressed inside main.js until the first widget that declares one.
      build.onResolve({ filter: /^claudian:widget-libraries$/ }, () => ({
        namespace: widgetLibrariesNamespace,
        path: 'all',
      }));

      build.onLoad({ filter: /.*/, namespace: widgetLibrariesNamespace }, () => {
        const libraries = Object.fromEntries(Object.entries(readWidgetLibraries(root)).map(([name, source]) => [
          name,
          compress(Buffer.from(source), zlibConstants.BROTLI_MODE_TEXT),
        ]));
        return {
          contents: [
            'import { brotliDecompressSync } from "node:zlib";',
            `const compressedLibraries = ${JSON.stringify(libraries)};`,
            'const loaded = new Map();',
            `export const widgetLibraryNames = Object.freeze(${JSON.stringify(Object.keys(widgetLibraryFiles))});`,
            'export function loadWidgetLibrary(name) {',
            '  if (!loaded.has(name)) {',
            '    const compressed = compressedLibraries[name];',
            '    if (!compressed) throw new Error(`Unknown widget library: ${name}`);',
            '    loaded.set(name, brotliDecompressSync(Buffer.from(compressed, "base64")).toString("utf8"));',
            '  }',
            '  return loaded.get(name);',
            '}',
          ].join('\n'),
          loader: 'js',
          watchFiles: [
            widgetScriptPath(root, 'widgetChart'), widgetScriptPath(root, 'widgetComponents'),
            ...Object.keys(widgetLibraryFiles).map(name => widgetLibraryPath(root, name)),
          ],
        };
      });

      build.onLoad({ filter: localeFilter }, (args) => {
        const dictionary = JSON.parse(readFileSync(args.path, 'utf8'));
        const exportNames = Object.keys(dictionary);
        if (!exportNames.every(name => /^[$A-Z_a-z][$\w]*$/.test(name))) {
          throw new Error(`Locale ${args.path} has a top-level key that cannot be exported`);
        }
        const locale = path.basename(args.path, '.json');
        return {
          contents: [
            `import { loadCompressedLocale } from ${JSON.stringify(localeCatalogSpecifier)};`,
            `const dictionary = loadCompressedLocale(${JSON.stringify(locale)});`,
            ...exportNames.map(name => `const ${name} = dictionary.${name};`),
            `export { ${exportNames.join(', ')} };`,
            'export default dictionary;',
          ].join('\n'),
          loader: 'js',
        };
      });
    },
  };
}

module.exports = { createCompressedStaticAssetsPlugin, readWidgetLibraries, widgetLibraryNames: Object.keys(widgetLibraryFiles) };
