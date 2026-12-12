import * as fs from 'node:fs/promises';

import { DesktopVault } from '@test/helpers/core/DesktopVault';

import { WidgetGuideStore } from '@/app/storage/WidgetGuideStore';
import { WIDGET_GUIDE_FILES, WIDGET_GUIDE_FOLDER } from '@/core/prompt/widgetGuide';

let vault: DesktopVault;

beforeEach(async () => { vault = await DesktopVault.create(); });
afterEach(async () => { await vault.dispose(); });

const guidePath = (name: string) => vault.resolve(`${WIDGET_GUIDE_FOLDER}/${name}`);

it('writes the shipped guide into the Vault and restores a file that drifted', async () => {
  const store = new WidgetGuideStore(vault.files);
  await store.ensure();
  for (const [name, content] of Object.entries(WIDGET_GUIDE_FILES)) {
    expect(await fs.readFile(guidePath(name), 'utf8')).toBe(content);
  }

  await fs.writeFile(guidePath('charts.md'), 'edited', 'utf8');
  await store.ensure();
  expect(await fs.readFile(guidePath('charts.md'), 'utf8')).toBe(WIDGET_GUIDE_FILES['charts.md']);
});

it('leaves unchanged guide files untouched, so a synced Vault sees no churn', async () => {
  const store = new WidgetGuideStore(vault.files);
  await store.ensure();
  const before = await fs.stat(guidePath('README.md'), { bigint: true });
  await store.ensure();
  const after = await fs.stat(guidePath('README.md'), { bigint: true });
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
});
