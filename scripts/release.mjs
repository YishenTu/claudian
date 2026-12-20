import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const cwd = new URL('../', import.meta.url);
const read = file => JSON.parse(readFileSync(new URL(file, cwd), 'utf8'));
const run = (command, ...args) => execFileSync(command, args, { cwd, stdio: 'inherit' });

const [increment, ...extra] = process.argv.slice(2);
if (!increment || increment.startsWith('-') || extra.length) {
  throw new Error('Usage: bun run release <patch|minor|major|version>');
}
if (execFileSync('git', ['status', '--porcelain', '-uno'], { cwd, encoding: 'utf8' }).trim()) {
  throw new Error('Commit or stash tracked changes before releasing.');
}

run('bun', 'ci');
// Bun adds a v prefix by default. Obsidian releases use the bare manifest version.
run('bun', 'pm', 'version', increment, '--no-git-tag-version');
const { version } = read('package.json');
const manifest = read('manifest.json');
manifest.version = version;
writeFileSync(new URL('manifest.json', cwd), JSON.stringify(manifest, null, 2) + '\n');
run(process.execPath, 'scripts/check-release-version.mjs', version);
run('git', 'commit', '-m', version, '--', 'package.json', 'manifest.json');
run('git', 'tag', '-a', version, '-m', version);
