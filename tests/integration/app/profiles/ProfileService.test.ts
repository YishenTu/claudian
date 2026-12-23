import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';

import { ProfileService } from '@/app/profiles/ProfileService';
import { ProfileStore } from '@/app/profiles/ProfileStore';
import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import type { ClaudianSettings } from '@/core/types';

function createSettings(persist = async (_settings: ClaudianSettings) => {}) {
  return new SettingsCoordinator(structuredClone(DEFAULT_CLAUDIAN_SETTINGS), persist);
}

it('loads only valid profile files, preserving ids and leaving malformed files untouched', async () => {
  const vault = await DesktopVault.create();
  try {
    const store = new ProfileStore(vault.files);
    const service = new ProfileService([], store, createSettings());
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
    const first = await new ProfileService([], store, createSettings()).save({
      name: 'Writer', description: '', providerId: 'claude', model: 'sonnet',
      reasoning: null, permissionMode: 'normal', prompt: 'First',
    });
    const second = await new ProfileService([], store, createSettings()).save({ ...first, id: undefined, name: 'WRITER', prompt: 'Second' });
    const service = new ProfileService((await store.load()).records, store, createSettings());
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

it('keeps the dragged order across reloads and lists later profiles after it', async () => {
  const vault = await DesktopVault.create();
  try {
    const store = new ProfileStore(vault.files);
    const persist = vi.fn(async () => {});
    const settings = createSettings(persist);
    const service = new ProfileService([], store, settings);
    const add = (name: string) => service.save({
      name, description: '', providerId: 'claude', model: 'sonnet', reasoning: null, permissionMode: null, prompt: '',
    });
    const names = (profiles: ProfileService) => profiles.list().map(profile => profile.name);
    const writer = await add('Writer');
    const editor = await add('Editor');
    const planner = await add('Planner');
    expect(names(service)).toEqual(['Editor', 'Planner', 'Writer']);

    await service.move(writer.id, { targetId: editor.id, placement: 'before' });
    expect(names(service)).toEqual(['Writer', 'Editor', 'Planner']);
    await service.move(writer.id, { targetId: planner.id, placement: 'after' });
    await service.move(editor.id, { targetId: planner.id, placement: 'after' });
    expect(names(service)).toEqual(['Planner', 'Editor', 'Writer']);

    await add('Analyst');
    await service.save({ ...writer, name: 'Author' });
    const reordered = ['Planner', 'Editor', 'Author', 'Analyst'];
    expect(names(service)).toEqual(reordered);
    expect(names(new ProfileService((await store.load()).records, store, settings))).toEqual(reordered);

    persist.mockRejectedValueOnce(new Error('write failed'));
    await expect(service.move(writer.id, { targetId: planner.id, placement: 'before' })).rejects.toThrow('write failed');
    expect(names(service)).toEqual(reordered);
  } finally {
    await vault.dispose();
  }
});
