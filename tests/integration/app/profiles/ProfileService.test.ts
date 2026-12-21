import { DesktopVault } from '@test/helpers/core/DesktopVault';

import { ProfileService } from '@/app/profiles/ProfileService';
import { ProfileStore } from '@/app/profiles/ProfileStore';

it('loads only valid profile files, preserving ids and leaving malformed files untouched', async () => {
  const vault = await DesktopVault.create();
  try {
    const store = new ProfileStore(vault.files);
    const service = new ProfileService([], store);
    const profile = await service.save({
      name: ' Writer ', description: 'Draft prose', providerId: 'claude', model: 'sonnet',
      reasoning: 'retired', permissionMode: 'old', prompt: 'Be concise.',
    });
    await expect(service.save({ ...profile, id: undefined, name: '  ' })).rejects.toThrow();
    await service.save({ ...profile, name: 'Editor' });
    const path = '.claudian/profiles';
    const stored = JSON.parse(await vault.read(`${path}/${profile.id}.json`));
    expect(stored).toEqual({ ...profile, name: 'Editor' });
    await vault.write(`${path}/other.json`, JSON.stringify(stored));
    await vault.write(`${path}/bad.json`, '{');
    expect(await store.load()).toEqual({ records: [stored], invalidCount: 2 });
    await service.remove(profile.id);
    expect(await store.load()).toEqual({ records: [], invalidCount: 2 });
    expect(await vault.read(`${path}/bad.json`)).toBe('{');
  } finally {
    await vault.dispose();
  }
});
