import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';

import { ProfileService } from '@/app/profiles/ProfileService';
import { ProfileStore } from '@/app/profiles/ProfileStore';
import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ClaudianSettings } from '@/core/types';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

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

it('initializes preferences once and repairs references only on explicit deletion', async () => {
  const vault = await DesktopVault.create();
  try {
    const store = new ProfileStore(vault.files);
    const settings = createSettings();
    const service = new ProfileService([], store, settings);
    await settings.mutateConditionally(draft => {
      draft.providerConfigs.claude = claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']);
      return service.initialize(draft);
    });
    const [original] = service.list();
    expect(original).toMatchObject({ name: 'Default', prompt: '', description: '' });
    expect(settings.getCommittedSettings().newChatProfileId).toBe(original.id);
    const second = await service.save({ ...original, id: undefined, name: 'Assistant' });
    await service.setPreference('newChatProfileId', second.id);
    await service.setPreference('delegationFallbackProfileId', original.id);
    const restored = new ProfileService((await store.load()).records, store, settings);
    await restored.move(original.id, { targetId: second.id, placement: 'before' });
    await settings.mutateConditionally(draft => restored.initialize(draft));
    expect(settings.getCommittedSettings()).toMatchObject({ newChatProfileId: second.id, delegationFallbackProfileId: original.id });
    vi.spyOn(store, 'remove').mockRejectedValueOnce(new Error('Cannot delete'));
    await expect(restored.remove(original.id)).rejects.toThrow('Cannot delete');
    expect(settings.getCommittedSettings().delegationFallbackProfileId).toBe(original.id);
    await restored.remove(original.id);
    expect(settings.getCommittedSettings().delegationFallbackProfileId).toBeUndefined();
    await restored.remove(second.id);
    const [replacement] = (await store.load()).records;
    expect(replacement).toMatchObject({ name: 'Default', permissionMode: 'manual', prompt: '' });
    expect(replacement.id).not.toBe(original.id);
    expect(settings.getCommittedSettings().newChatProfileId).toBe(replacement.id);
    await settings.mutateConditionally(draft => new ProfileService([], store, settings).initialize(draft));
    expect((await store.load()).records).toEqual([replacement]);
  } finally {
    await vault.dispose();
  }
});

it('uses approval-safe defaults for a delayed replacement after restart', async () => {
  const vault = await DesktopVault.create();
  try {
    const store = new ProfileStore(vault.files);
    const settings = createSettings();
    const service = new ProfileService([], store, settings);
    const profile = await service.save({
      name: 'Reviewer', description: '', prompt: '', providerId: 'claude', model: 'sonnet', reasoning: null, permissionMode: 'yolo',
    });
    await service.setPreference('newChatProfileId', profile.id);
    await settings.mutate(draft => { draft.providerConfigs.claude = { enabled: false }; });
    await service.remove(profile.id);
    expect(service.list()).toHaveLength(0);
    const restored = new ProfileService((await store.load()).records, store, settings);
    await settings.mutateConditionally(draft => {
      draft.permissionMode = 'yolo';
      draft.providerConfigs.claude = { ...claudeCatalogFixture(), enabled: true, permissionMode: 'yolo' };
      return restored.initialize(draft);
    });
    expect(restored.list()).toMatchObject([{ name: 'Default', permissionMode: 'manual' }]);
  } finally { await vault.dispose(); }
});
