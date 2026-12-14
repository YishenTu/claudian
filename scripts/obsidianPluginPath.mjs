import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** New installations use the manifest id. Keep an existing checkout in its legacy folder. */
export function obsidianPluginPath(vault, checkout) {
  if (!vault || !existsSync(vault)) return null;
  const readId = file => JSON.parse(readFileSync(file, 'utf8')).id;
  const id = readId(path.join(checkout, 'manifest.json'));
  const plugins = path.join(vault, '.obsidian', 'plugins');
  const current = path.join(plugins, id);
  const legacy = path.join(plugins, 'claudian');
  const currentManifest = path.join(current, 'manifest.json');
  const legacyManifest = path.join(legacy, 'manifest.json');
  if (existsSync(currentManifest) && readId(currentManifest) !== id) {
    throw new Error(`Another plugin is installed at ${current}`);
  }
  if (current === legacy || !existsSync(legacyManifest) || readId(legacyManifest) !== id) return current;
  if (existsSync(currentManifest)) {
    throw new Error(`Multiple installations of ${id} found at ${current} and ${legacy}. Keep only one before building.`);
  }
  return legacy;
}
