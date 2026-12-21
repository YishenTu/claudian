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
    const pi = await service.save({
      ...profile, id: undefined, providerId: 'pi', model: 'pi:anthropic/selected', permissionMode: null, reasoning: null,
    });
    expect(await store.load()).toEqual({ records: [pi], invalidCount: 2 });
    expect(JSON.parse(await vault.read(`${path}/${pi.id}.json`))).toMatchObject({ permissionMode: null });
    expect(await vault.read(`${path}/bad.json`)).toBe('{');
  } finally {
    await vault.dispose();
  }
});

it('reports ambiguous synced names until one profile is renamed, keeping both ids', async () => {
  const vault = await DesktopVault.create();
  try {
    const store = new ProfileStore(vault.files);
    const first = await new ProfileService([], store).save({
      name: 'Writer', description: '', providerId: 'claude', model: 'sonnet',
      reasoning: null, permissionMode: 'normal', prompt: 'First',
    });
    const second = await new ProfileService([], store).save({ ...first, id: undefined, name: 'WRITER', prompt: 'Second' });
    const service = new ProfileService((await store.load()).records, store);
    expect(service.lookupByName('writer')).toEqual({ status: 'ambiguous' });
    expect(service.get(first.id)).toEqual(first);
    expect(service.get(second.id)).toEqual(second);
    await expect(service.save({ ...first, name: 'writer' })).rejects.toMatchObject({ reason: 'duplicate' });
    expect(service.lookupByName('Editor')).toEqual({ status: 'missing' });
    const renamed = await service.save({ ...second, name: 'Editor' });
    expect(service.lookupByName('writer')).toEqual({ status: 'found', profile: first });
    expect(service.lookupByName('EDITOR')).toEqual({ status: 'found', profile: renamed });
    expect((await store.load()).records).toHaveLength(2);
  } finally {
    await vault.dispose();
  }
});
