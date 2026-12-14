import esbuild from 'esbuild';
import { builtinModules } from 'node:module';
import path from 'path';
import process from 'process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
} from 'fs';
import { obsidianPluginPath } from './scripts/obsidianPluginPath.mjs';
import { assertRuntimeDependencyParity } from './scripts/runtimeDependencyParity.mjs';
import rendererSafeUnrefHelpers from './scripts/rendererSafeUnref.js';
import desktopRuntimeAliasHelpers from './scripts/desktopRuntimeAliases.js';
import compressedStaticAssetsHelpers from './scripts/compressedStaticAssets.js';

const {
  findUnsafeTimerUnrefSites,
  patchRendererUnsafeUnrefSites,
} = rendererSafeUnrefHelpers;
const { createDesktopRuntimeAliases, createDesktopRuntimeDefines } = desktopRuntimeAliasHelpers;
const { createCompressedStaticAssetsPlugin } = compressedStaticAssetsHelpers;

// Load .env.local if it exists
if (existsSync('.env.local')) {
  const envContent = readFileSync('.env.local', 'utf-8');
  for (const line of envContent.split('\n')) {
    const match = line.match(/^([^=]+)=["']?(.+?)["']?$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2];
    }
  }
}

const prod = process.argv[2] === 'production';
if (prod) assertRuntimeDependencyParity(process.cwd());

const styles = 'src/style/index.css';
const checkStyleModules = {
  name: 'check-style-modules',
  setup(build) {
    // esbuild otherwise leaves remote @imports in the installed stylesheet.
    build.onResolve({ filter: /^(?:https?:)?\/\//i }, ({ kind, path }) => {
      if (kind === 'import-rule') return { errors: [{ text: `Expected a local CSS module: ${path}` }] };
    });

    build.onLoad({ filter: /[\\/]src[\\/]style[\\/]index\.css$/ }, ({ path: index }) => {
      const dir = path.dirname(index);
      const contents = readFileSync(index, 'utf8');
      const imports = new Set();
      const errors = [];
      const pattern = /^\s*@import\s+(?:url\()?['"]([^'"]+)['"]\)?\s*;/gm;
      const uncommented = contents.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [, specifier] of uncommented.matchAll(pattern)) {
        const file = path.resolve(dir, specifier);
        if (!file.startsWith(dir + path.sep) || !file.endsWith('.css')) {
          errors.push({ text: `Invalid @import in ${styles}: ${specifier}` });
        } else {
          imports.add(file);
        }
      }
      if (!imports.size) errors.push({ text: `No @import entries found in ${styles}` });

      // esbuild watches imports itself. Also watch directories for new, unregistered files.
      const watchDirs = [dir];
      for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isDirectory()) watchDirs.push(file);
        if (entry.isFile() && file !== index && file.endsWith('.css') && !imports.has(file)) {
          const name = path.relative(dir, file).split(path.sep).join('/');
          errors.push({ text: `CSS file not imported in ${styles}: ${name}` });
        }
      }
      return { contents, loader: 'css', resolveDir: dir, watchDirs, errors };
    });
  },
};

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getNamedImportAliases(contents, exportName, moduleNames) {
  const aliases = new Set([exportName]);
  const importPattern = /import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
  let match;

  while ((match = importPattern.exec(contents)) !== null) {
    const [, specifiers, moduleName] = match;
    if (!moduleNames.includes(moduleName)) continue;

    for (const specifier of specifiers.split(',')) {
      const parts = specifier.trim().split(/\s+as\s+/);
      if (parts[0] === exportName) {
        aliases.add(parts[1] ?? exportName);
      }
    }
  }

  return [...aliases];
}

function patchSdkImportMetaUrl(contents) {
  let patched = contents.replace(
    'createRequire(import.meta.url)',
    'createRequire(__filename)',
  );

  for (const alias of getNamedImportAliases(patched, 'createRequire', ['module', 'node:module'])) {
    patched = patched.replace(
      new RegExp(`\\b${escapeRegExp(alias)}\\(import\\.meta\\.url\\)`, 'g'),
      `${alias}(__filename)`,
    );
  }

  for (const alias of getNamedImportAliases(patched, 'fileURLToPath', ['url', 'node:url'])) {
    patched = patched.replace(
      new RegExp(`\\b${escapeRegExp(alias)}\\(import\\.meta\\.url\\)`, 'g'),
      '__filename',
    );
  }

  return patched;
}

const patchSdkImportMeta = {
  name: 'patch-sdk-import-meta',
  setup(build) {
    build.onLoad(
      {
        filter: /[\\/]node_modules[\\/](?:@anthropic-ai[\\/]claude-agent-sdk[\\/](?:sdk|core(?:-[A-Za-z0-9]+)?)\.mjs)$/,
      },
      async (args) => {
        const contents = await fsPromises.readFile(args.path, 'utf8');
        return {
          contents: patchSdkImportMetaUrl(contents),
          loader: 'js',
        };
      },
    );
  },
};

// The Claude SDK `/core` entry imports its zod and MCP peers only for
// `createSdkMcpServer()`, which Claudian does not use. Marking those
// SDK-issued imports side-effect-free lets esbuild drop them when unused
// instead of evaluating their module graphs for their top-level effects.
const omitUnusedClaudeSdkPeers = {
  name: 'omit-unused-claude-sdk-peers',
  setup(build) {
    build.onResolve({ filter: /^(?:zod|@modelcontextprotocol\/sdk)(?:\/|$)/ }, async (args) => {
      if (args.pluginData?.omitUnusedClaudeSdkPeers) return undefined;
      if (!/[\\/]node_modules[\\/]@anthropic-ai[\\/]claude-agent-sdk[\\/]/.test(args.importer)) {
        return undefined;
      }

      const result = await build.resolve(args.path, {
        importer: args.importer,
        kind: args.kind,
        pluginData: { omitUnusedClaudeSdkPeers: true },
        resolveDir: args.resolveDir,
      });
      return result.errors.length > 0 ? result : { ...result, sideEffects: false };
    });
  },
};

function createPatchRendererUnsafeUnref(outputPaths) {
  return {
    name: 'patch-renderer-unsafe-unref',
    setup(build) {
      build.onEnd(async (result) => {
        if (result.errors.length > 0) return;

        for (const outputPath of outputPaths) {
          if (!existsSync(outputPath)) continue;
          const bundlePath = path.join(process.cwd(), outputPath);
          const originalContents = await fsPromises.readFile(bundlePath, 'utf8');
          const patchedBundle = patchRendererUnsafeUnrefSites(originalContents);

          if (patchedBundle.contents !== originalContents) {
            await fsPromises.writeFile(bundlePath, patchedBundle.contents, 'utf8');
          }

          const unsafeMatches = findUnsafeTimerUnrefSites(patchedBundle.contents);
          if (unsafeMatches.length > 0) {
            const details = unsafeMatches
              .slice(0, 5)
              .map((match) => `line ${match.line}: ${match.snippet}`)
              .join('\n');

            throw new Error(
              `Renderer-unsafe timer .unref() calls remain in ${outputPath}:\n${details}`,
            );
          }
        }
      });
    },
  };
}

// Plugin to copy built files to Obsidian plugin folder
const copyToObsidian = {
  name: 'copy-to-obsidian',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length > 0) return;
      const destination = obsidianPluginPath(process.env.OBSIDIAN_VAULT, process.cwd());
      if (!destination) return;
      mkdirSync(destination, { recursive: true });

      const files = ['main.js', 'manifest.json', 'styles.css'].filter(existsSync);
      for (const file of files) {
        copyFileSync(file, path.join(destination, file));
      }
      if (files.length) console.log(`Copied ${files.join(', ')} to Obsidian plugin folder`);
    });
  }
};

const external = [
  'obsidian',
  'electron',
  '@codemirror/autocomplete',
  '@codemirror/collab',
  '@codemirror/commands',
  '@codemirror/language',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/common',
  '@lezer/highlight',
  '@lezer/lr',
  ...builtinModules,
  // Older build hosts omit prefix-only modules such as node:sqlite from builtinModules.
  'node:*',
];

const options = {
  entryPoints: { main: 'src/main.ts', styles },
  alias: {
    ...createDesktopRuntimeAliases(),
  },
  bundle: true,
  define: createDesktopRuntimeDefines(),
  plugins: [
    checkStyleModules,
    patchSdkImportMeta,
    omitUnusedClaudeSdkPeers,
    createCompressedStaticAssetsPlugin(),
    createPatchRendererUnsafeUnref(['main.js']),
    copyToObsidian,
  ],
  external,
  format: 'cjs',
  loader: { '.wasm': 'binary' },
  target: 'es2022',
  charset: 'utf8',
  logLevel: prod ? 'warning' : 'info',
  minify: prod,
  sourcemap: prod ? false : 'inline',
  treeShaking: true,
  outdir: '.',
};

if (prod) {
  await esbuild.build(options);
} else {
  const context = await esbuild.context(options);
  await context.watch();
}
