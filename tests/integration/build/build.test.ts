import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function writeStyles(root: string) {
  const dir = path.join(root, 'src/style');
  await mkdir(path.join(dir, 'base'), { recursive: true });
  await writeFile(path.join(dir, 'index.css'), '@import url("./base/reset.css");\n@import "./overrides.css";');
  await writeFile(path.join(dir, 'base/reset.css'), '.plugin { display: block; }');
  await writeFile(path.join(dir, 'overrides.css'), '.plugin { display: flex; }');
}

describe('build script', () => {
  it('leaves prefix-only Node modules to the runtime when the build host omits them from builtinModules', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'claudian-node-builtins-'));
    try {
      await writeStyles(root);
      await Promise.all(['package.json', 'package-lock.json', 'bun.lock'].map(file => (
        copyFile(path.resolve(file), path.join(root, file))
      )));
      await writeFile(path.join(root, 'src/main.ts'), `
        export function loadSqlite() { return require('node:sqlite'); }
      `);
      // Node 22's builtinModules omits modules that require the node: prefix.
      const preload = `
        import module from 'node:module';
        module.builtinModules = module.builtinModules.filter(name => !name.startsWith('node:'));
        module.syncBuiltinESMExports();
      `;
      execFileSync(process.execPath, [
        '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
        path.resolve('esbuild.config.mjs'), 'production',
      ], {
        cwd: root,
        env: { ...process.env, OBSIDIAN_VAULT: '' },
        stdio: 'pipe',
      });

      const pluginModule = { exports: {} as { loadSqlite(): unknown } };
      const sqlite = { DatabaseSync: class {} };
      Function('require', 'module', 'exports', await readFile(path.join(root, 'main.js'), 'utf8'))(
        (name: string) => {
          if (name === 'node:sqlite') return sqlite;
          throw new Error(`Unexpected runtime dependency: ${name}`);
        }, pluginModule, pluginModule.exports,
      );
      expect(pluginModule.exports.loadSqlite()).toBe(sqlite);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  async function buildInVault(
    layout: 'empty' | 'current' | 'legacy' | 'both',
    commentedOutModule?: string,
  ) {
    const root = await mkdtemp(path.join(tmpdir(), 'claudian-install-'));
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    const vault = path.join(root, 'vault');
    const plugins = path.join(vault, '.obsidian', 'plugins');
    await mkdir(plugins, { recursive: true });
    await writeStyles(root);
    await Promise.all(['package.json', 'package-lock.json', 'bun.lock', 'manifest.json'].map(name =>
      copyFile(path.resolve(name), path.join(root, name))));
    await writeFile(path.join(root, 'src/main.ts'), 'export const version = 2;');
    if (commentedOutModule) {
      await writeFile(path.join(root, 'src/style', commentedOutModule), '.extra { display: flex; }');
      await appendFile(path.join(root, 'src/style/index.css'), `\n/*\n@import "./${commentedOutModule}";\n*/`);
    }
    const { id }: { id: string } = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
    const existing = { empty: [], current: [id], legacy: ['claudian'], both: [id, 'claudian'] }[layout];
    for (const dir of existing) {
      await mkdir(path.join(plugins, dir));
      await writeFile(path.join(plugins, dir, 'manifest.json'), JSON.stringify({ id }));
      await writeFile(path.join(plugins, dir, 'main.js'), 'previous build');
    }
    const build = spawnSync(process.execPath, [path.resolve('esbuild.config.mjs'), 'production'], {
      cwd: root, env: { ...process.env, OBSIDIAN_VAULT: vault }, encoding: 'utf8',
    });
    return { root, plugins, build, id };
  }

  it.each(['empty', 'current', 'legacy'] as const)('installs into exactly one plugin directory (%s vault)', async layout => {
    const { root, plugins, build, id } = await buildInVault(layout);
    expect(build.status).toBe(0);
    const css = await readFile(path.join(root, 'styles.css'), 'utf8');
    expect(css).toMatch(/display:block.*display:flex/);
    const destination = layout === 'legacy' ? 'claudian' : id;
    expect(await readdir(plugins)).toEqual([destination]);
    for (const name of ['manifest.json', 'main.js', 'styles.css']) {
      expect(await readFile(path.join(plugins, destination, name))).toEqual(await readFile(path.join(root, name)));
    }
  });

  it('leaves both copies intact when the vault has two installations', async () => {
    const { plugins, build, id } = await buildInVault('both');
    expect(build.status).not.toBe(0);
    expect(build.stderr).toContain('Multiple installations');
    for (const dir of [id, 'claudian']) {
      expect(await readFile(path.join(plugins, dir, 'main.js'), 'utf8')).toBe('previous build');
      expect(await readFile(path.join(plugins, dir, 'manifest.json'), 'utf8')).toBe(JSON.stringify({ id }));
      expect(await readdir(path.join(plugins, dir))).not.toContain('styles.css');
    }
  });

  it('blocks installation when a nested CSS module is only imported inside a comment', async () => {
    const { plugins, build, id } = await buildInVault('current', 'base/forgotten.css');
    expect(build.status).not.toBe(0);
    expect(build.stderr).toContain('base/forgotten.css');
    expect(await readFile(path.join(plugins, id, 'main.js'), 'utf8')).toBe('previous build');
    expect(await readdir(path.join(plugins, id))).not.toContain('styles.css');
  });
});
