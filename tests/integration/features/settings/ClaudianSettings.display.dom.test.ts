/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { TEST_CODEX_CATALOG } from '@test/helpers/codexModels';
import { firePointer } from '@test/helpers/dom/pointer';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { createFile } from '@test/helpers/vaultEntries';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice, Setting } from 'obsidian';

import { ProfileService } from '@/app/profiles/ProfileService';
import { ProfileStore } from '@/app/profiles/ProfileStore';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderSettingsTabRenderer } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { setLocale, t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { updateClaudeProviderSettings } from '@/providers/claude/settings';
import { codexProviderRegistration } from '@/providers/codex/registration';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  setLocale('en');
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await ProviderWorkspaceRegistry.disposeInitialized();
  ProviderWorkspaceRegistry.clear();
  document.body.replaceChildren();
});

/** A display option's Off or On button. */
const choice = (container: HTMLElement, option: TranslationKey, on: boolean) => within(within(container).getByRole('group', { name: t(option) }))
  .getByRole('button', { name: t(on ? 'common.on' : 'common.off') });

const openDualOptions = (container: HTMLElement) => fireEvent.click(within(container).getByRole('tab', { name: 'Dual' }));

async function createSettings(
  overrides: Partial<ClaudianSettings> = {},
  beforePersist = async () => {},
  onCommit = (_settings: Readonly<ClaudianSettings>) => {},
  afterPublish?: () => void,
) {
  const persist = vi.fn(beforePersist);
  const fixture = await createFeatureHostFixture({
    settings: {
      enableAutoTitleGeneration: false, ...overrides,
      providerConfigs: {
        claude: { enabled: true, ...claudeCatalogFixture(['sonnet']), ...overrides.providerConfigs?.claude },
        codex: { enabled: true, visibleModels: ['gpt-5.5'], discoveredModels: structuredClone(TEST_CODEX_CATALOG), ...overrides.providerConfigs?.codex },
      },
    },
    beforePersist: persist, afterPublish,
  });
  const { host, settings, coordinator, vault } = fixture;
  const getAdapter = vi.spyOn(fixture.storage, 'getAdapter');
  const mutate = host.mutateSettings.bind(host);
  const mutations = vi.spyOn(host, 'mutateSettings').mockImplementation(async mutation => {
    await mutate(mutation);
    onCommit(settings);
  });
  const providers = [claudeProviderRegistration, codexProviderRegistration].map(registration => {
    const { id } = registration;
    ProviderRegistry.register(id, registration);
    const render = vi.fn<ProviderSettingsTabRenderer['render']>((container, context) => {
      container.createEl('p', { text: `${id} settings loaded` });
      new Setting(container).addButton(button => button.setButtonText(`Enable ${id}`).onClick(async () => {
        await coordinator.mutate(draft => {
          draft.providerConfigs[id] = { ...draft.providerConfigs[id], enabled: true };
        });
        context.notifyProviderModelOptionsChanged(id);
      }));
    });
    const initialize = vi.fn(async () => ({ settingsTabRenderer: { render } }));
    ProviderWorkspaceRegistry.register(id, { initialize });
    return { id, initialize, render };
  });
  const container = document.body.createEl('main');
  container.textContent = 'Obsolete settings';
  const plugin = createObsidianPlugin(host.app, {
    id: 'test-settings', name: 'Test settings', author: 'Test', description: '', version: '1.0.0', minAppVersion: '1.0.0',
  });
  const tab = new ClaudianSettingTab(host.app, plugin, host);
  const dispose = mountSettingTab(tab, container);
  cleanups.push(async () => { dispose(); await coordinator.persistCurrent(); await fixture.dispose(); });
  return { vault, coordinator, tab, settings, storage: fixture.settingsStorage, persist, container, host, getAdapter, providers, dispose, mutations, notifications: fixture.notifications };
}

it('creates a profile from the Profiles tab and rejects duplicate names in the editor', async () => {
  const h = await createSettings();
  const ui = within(h.container);
  fireEvent.click(ui.getByRole('button', { name: 'Profiles' }));
  fireEvent.click(ui.getByRole('button', { name: 'Add profile' }));
  const editor = () => within(within(document.body).getByRole('dialog'));
  const name = editor().getByRole<HTMLInputElement>('textbox', { name: 'Name' });
  fireEvent.input(name, { target: { value: 'Writer' } });
  const model = editor().getByRole<HTMLSelectElement>('combobox', { name: 'Model' });
  const logo = () => within(document.body).getByRole('dialog').querySelector('.claudian-profile-tile [data-provider]')!.getAttribute('data-provider');
  expect(logo()).toBe('claude');
  expect(model.getAttribute('aria-description')).toBe('Claude Code');
  const codex = within(within(model).getByRole('group', { name: 'Codex' })).getByRole<HTMLOptionElement>('option', { name: 'GPT-5.5' });
  fireEvent.change(model, { target: { value: codex.value } });
  expect(logo()).toBe('codex');
  expect(model.getAttribute('aria-description')).toBe('Codex');
  fireEvent.input(editor().getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Answer in haiku' } });
  expect(editor().getByRole('option', { name: 'Approve for me' })).toBeDefined();
  expect(await axe(within(document.body).getByRole('dialog'))).toHaveNoViolations();
  fireEvent.click(editor().getByRole('button', { name: 'Save' }));
  const duplicate = await ui.findByRole('button', { name: 'Duplicate Writer' });
  expect(ui.getByText('GPT-5.5')).toBeDefined();
  expect(ui.getByText('High · Approve for me')).toBeDefined();
  expect(h.host.profiles.list()).toMatchObject([{ name: 'Writer', prompt: 'Answer in haiku' }]);
  fireEvent.click(duplicate);
  expect(editor().getByRole<HTMLTextAreaElement>('textbox', { name: 'Prompt' }).value).toBe('Answer in haiku');
  fireEvent.input(editor().getByRole('textbox', { name: 'Name' }), { target: { value: ' writer ' } });
  fireEvent.click(editor().getByRole('button', { name: 'Save' }));
  expect((await editor().findByRole('alert')).textContent).toMatch(/already/);
  fireEvent.input(editor().getByRole('textbox', { name: 'Name' }), { target: { value: 'Editor' } });
  fireEvent.click(editor().getByRole('button', { name: 'Save' }));
  fireEvent.click(await ui.findByRole('button', { name: 'Edit Editor' }));
  fireEvent.input(editor().getByRole('textbox', { name: 'Name' }), { target: { value: 'Reviewer' } });
  fireEvent.click(editor().getByRole('button', { name: 'Save' }));
  fireEvent.click(await ui.findByRole('button', { name: 'Delete Reviewer' }));
  fireEvent.click(editor().getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(h.host.profiles.list()).toMatchObject([{ name: 'Writer', providerId: 'codex' }]));
  expect(ui.getByRole('button', { name: 'Edit Writer' })).toBeDefined();
  expect(ui.queryByRole('button', { name: 'Edit Reviewer' })).toBeNull();
});

describe('profile order', () => {
  const SIZE = 100;
  const COLUMNS = 2;
  /** How far the settings pane around the cards is scrolled. */
  let paneScroll = 0;
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  // jsdom has no layout: profile cards fill rows of two.
  beforeEach(() => {
    paneScroll = 0;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains('claudian-profile-list')) return new DOMRect(0, -paneScroll);
      if (!this.classList.contains('claudian-profile-item')) return originalRect.call(this);
      const index = Array.from(this.parentElement!.children).indexOf(this);
      return new DOMRect((index % COLUMNS) * SIZE, Math.floor(index / COLUMNS) * SIZE - paneScroll, SIZE, SIZE);
    };
  });
  afterEach(() => { HTMLElement.prototype.getBoundingClientRect = originalRect; });

  function drag(from: Element, [startX, startY]: [number, number], [endX, endY]: [number, number]) {
    firePointer('pointerDown', from, startY, startX);
    firePointer('pointerMove', document, endY, endX);
    firePointer('pointerUp', document, endY, endX);
  }

  async function openProfiles(afterPublish?: () => void) {
    let failure: Error | undefined;
    const h = await createSettings({}, async () => {
      const error = failure;
      failure = undefined;
      if (error) throw error;
    }, undefined, afterPublish);
    for (const name of ['Editor', 'Planner', 'Writer']) {
      await h.host.profiles.save({
        name, description: '', providerId: 'claude', model: 'sonnet', permissionMode: null, reasoning: null, prompt: '',
      });
    }
    const ui = within(h.container);
    fireEvent.click(ui.getByRole('button', { name: 'Profiles' }));
    return {
      ...h, ui,
      edit: (name: string) => ui.getByRole('button', { name: `Edit ${name}` }),
      cardName: (name: string) => within(ui.getByRole('group', { name })).getByText(name),
      shown: () => ui.getAllByRole('button', { name: /^Edit / }).map(button => button.getAttribute('aria-label')!.slice(5)),
      saved: () => h.host.profiles.list().map(profile => profile.name),
      failNextSave: () => { failure = new Error('write failed'); },
    };
  }

  it('saves new chat and delegation preferences independently and can link them again', async () => {
    const h = await openProfiles();
    const [editor, planner, writer] = h.host.profiles.list();
    const chats = h.ui.getByRole<HTMLSelectElement>('combobox', { name: 'New chats' });
    const fallback = h.ui.getByRole<HTMLSelectElement>('combobox', { name: 'Delegation fallback' });
    expect(fallback.selectedOptions[0].textContent).toBe('Same as new chats');
    fireEvent.change(chats, { target: { value: planner.id } });
    fireEvent.change(fallback, { target: { value: writer.id } });
    await Promise.all([controlChangeSettled(chats), controlChangeSettled(fallback)]);
    expect(await h.storage.load()).toMatchObject({ newChatProfileId: planner.id, delegationFallbackProfileId: writer.id });
    fireEvent.change(chats, { target: { value: editor.id } });
    await controlChangeSettled(chats);
    expect(fallback.value).toBe(writer.id);
    h.failNextSave();
    fireEvent.change(fallback, { target: { value: '' } });
    await controlChangeSettled(fallback);
    expect(fallback.value).toBe(writer.id);
    fireEvent.change(fallback, { target: { value: '' } });
    await controlChangeSettled(fallback);
    expect((await h.storage.load()).delegationFallbackProfileId).toBeUndefined();
    expect((await h.storage.load()).newChatProfileId).toBe(editor.id);
    expect(await axe(h.container)).toHaveNoViolations();
  });

  it('shows both preferences with a single profile and preserves a missing synced choice', async () => {
    const h = await createSettings({ newChatProfileId: 'pending', delegationFallbackProfileId: 'other' });
    const profile = await h.host.profiles.save({
      name: 'Default', description: '', providerId: 'claude', model: 'sonnet', permissionMode: null, reasoning: null, prompt: '',
    });
    const ui = within(h.container);
    fireEvent.click(ui.getByRole('button', { name: 'Profiles' }));
    const chats = ui.getByRole<HTMLSelectElement>('combobox', { name: 'New chats' });
    expect(chats.value).toBe('pending');
    expect(chats.selectedOptions[0].disabled).toBe(true);
    fireEvent.change(chats, { target: { value: profile.id } });
    await controlChangeSettled(chats);
    expect(await h.storage.load()).toMatchObject({ newChatProfileId: profile.id, delegationFallbackProfileId: 'other' });
    expect(ui.getByRole<HTMLSelectElement>('combobox', { name: 'Delegation fallback' }).value).toBe('other');
  });

  it('drags a profile across rows and columns, leaving its action buttons alone', async () => {
    const h = await openProfiles();
    const card = (name: string) => h.ui.getByRole('group', { name });
    expect(h.shown()).toEqual(['Editor', 'Planner', 'Writer']);
    // Editor and Planner share the first row; Writer starts the second.
    drag(h.ui.getByRole('button', { name: 'Duplicate Writer' }), [50, 150], [150, 50]);
    expect(h.shown()).toEqual(['Editor', 'Planner', 'Writer']);

    firePointer('pointerDown', h.cardName('Writer'), 150, 50);
    firePointer('pointerMove', document, 60, 140);
    expect(card('Writer').style.transform).toBe('translate(90px, -90px)');
    expect(card('Planner').style.transform).toBe('translate(-100px, 100px)');
    expect(card('Editor').style.transform).toBe('');
    firePointer('pointerUp', document, 60, 140);
    // The browser's click for that release does not open the card.
    fireEvent.click(h.cardName('Writer'));
    expect(within(document.body).queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(h.shown()).toEqual(['Editor', 'Writer', 'Planner']));
    expect(h.saved()).toEqual(['Editor', 'Writer', 'Planner']);
    expect(card('Writer').style.transform).toBe('');

    // A sideways drag sorts within a row.
    drag(h.cardName('Editor'), [50, 50], [150, 50]);
    await waitFor(() => expect(h.shown()).toEqual(['Writer', 'Editor', 'Planner']));
    expect(await axe(h.container)).toHaveNoViolations();
  });

  it('keeps a lifted card under the pointer while the settings pane scrolls', async () => {
    const h = await openProfiles();
    const card = h.ui.getByRole('group', { name: 'Editor' });
    firePointer('pointerDown', h.cardName('Editor'), 50, 50);
    firePointer('pointerMove', document, 60, 50);
    expect(card.style.transform).toBe('translate(0px, 10px)');
    // The pane scrolls most of a row with the pointer held still, bringing Writer's slot under it.
    paneScroll = 80;
    fireEvent.scroll(h.container);
    expect(card.style.transform).toBe('translate(0px, 90px)');
    firePointer('pointerUp', document, 60, 50);
    await waitFor(() => expect(h.shown()).toEqual(['Planner', 'Writer', 'Editor']));
  });

  it('opens one editor from anywhere on a card, but not from its actions', async () => {
    const h = await openProfiles();
    const page = within(document.body);
    const card = within(h.ui.getByRole('group', { name: 'Planner' }));
    for (const target of [card.getByText(/sonnet/i), card.getByRole('button', { name: 'Edit Planner' })]) {
      fireEvent.click(target);
      const editor = within(page.getByRole('dialog', { name: 'Edit profile' }));
      expect(editor.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Planner');
      fireEvent.click(editor.getByRole('button', { name: 'Cancel' }));
      expect(page.queryByRole('dialog')).toBeNull();
    }
    fireEvent.click(card.getByRole('button', { name: 'Duplicate Planner' }));
    expect(page.getByRole('dialog', { name: 'Add profile' })).toBeDefined();
  });

  it('moves a profile with the arrow keys and keeps focus on its action', async () => {
    const h = await openProfiles();
    h.edit('Editor').focus();
    fireEvent.keyDown(h.edit('Editor'), { key: 'ArrowDown' });
    await waitFor(() => expect(h.shown()).toEqual(['Planner', 'Editor', 'Writer']));
    expect(document.activeElement).toBe(h.edit('Editor'));
    fireEvent.keyDown(h.edit('Editor'), { key: 'ArrowLeft' });
    await waitFor(() => expect(h.shown()).toEqual(['Editor', 'Planner', 'Writer']));
    expect(h.saved()).toEqual(['Editor', 'Planner', 'Writer']);
  });

  it('keeps focus on the moved profile when synced profiles share a name', async () => {
    const h = await createSettings();
    const profile = { name: 'Writer', providerId: 'claude', model: 'sonnet', permissionMode: null, reasoning: null, prompt: '' };
    Object.assign(h.host, { profiles: new ProfileService([
      { ...profile, id: 'first', description: 'First' }, { ...profile, id: 'second', description: 'Second' },
    ], new ProfileStore(h.vault.files), h.coordinator) });
    const ui = within(h.container);
    fireEvent.click(ui.getByRole('button', { name: 'Profiles' }));
    const [first] = ui.getAllByRole('button', { name: 'Delete Writer' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    await waitFor(() => expect(ui.getAllByRole('group', { name: 'Writer' }).map(card => within(card).getByText(/First|Second/).textContent))
      .toEqual(['Second', 'First']));
    expect(document.activeElement).toBe(ui.getAllByRole('button', { name: 'Delete Writer' })[1]);
  });

  it('counts every arrow key pressed before the first move is saved', async () => {
    const h = await openProfiles();
    fireEvent.keyDown(h.edit('Editor'), { key: 'ArrowRight' });
    fireEvent.keyDown(h.edit('Editor'), { key: 'ArrowRight' });
    await waitFor(() => expect(h.shown()).toEqual(['Planner', 'Writer', 'Editor']));
  });

  it.each(['persistence', 'publication'])('shows the committed profile list after a deletion fails during %s', async failure => {
    let failPublication = false;
    const h = await openProfiles(() => { if (failPublication) throw new Error('Refresh failed'); });
    const [editor, planner] = h.host.profiles.list();
    const chats = h.ui.getByRole<HTMLSelectElement>('combobox', { name: 'New chats' });
    fireEvent.change(chats, { target: { value: editor.id } });
    await controlChangeSettled(chats);
    failPublication = failure === 'publication';
    if (!failPublication) h.failNextSave();
    vi.mocked(Notice).mockClear();
    fireEvent.click(h.ui.getByRole('button', { name: 'Delete Editor' }));
    fireEvent.click(within(document.body).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(Notice).toHaveBeenCalled());
    expect(h.shown()).toEqual(failPublication ? ['Planner', 'Writer'] : ['Editor', 'Planner', 'Writer']);
    expect(chats.value).toBe(failPublication ? planner.id : editor.id);
    expect(Notice).toHaveBeenCalledWith(t(failPublication ? 'settings.refreshFailed' : 'settings.profiles.failure'));
  });

  it('restores the order and reports a failed save', async () => {
    const h = await openProfiles();
    h.failNextSave();
    vi.mocked(Notice).mockClear();
    drag(h.cardName('Writer'), [50, 150], [50, 50]);
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('Could not update the profile.'));
    expect(h.shown()).toEqual(['Editor', 'Planner', 'Writer']);
    expect(h.saved()).toEqual(['Editor', 'Planner', 'Writer']);
  });

  it('drops a held drag when settings close', async () => {
    const h = await openProfiles();
    firePointer('pointerDown', h.cardName('Writer'), 150, 50);
    firePointer('pointerMove', document, 0);
    h.dispose();
    firePointer('pointerUp', document, 0);
    await h.host.mutateSettings(() => {});
    expect(h.saved()).toEqual(['Editor', 'Planner', 'Writer']);
  });
});

it('keeps saved and unsaved profile choices across models until the provider changes', async () => {
  const catalog = claudeCatalogFixture(['sonnet', 'opus', 'haiku'], ['low', 'medium', 'high']);
  catalog.discoveredModels[2].supportedEffortLevels = ['high'];
  const { container, host } = await createSettings({
    providerConfigs: { claude: catalog },
    savedProviderPermissionMode: { claude: 'yolo' },
  });
  const profile = await host.profiles.save({
    name: 'Writer', description: '', providerId: 'claude', model: 'sonnet',
    permissionMode: 'manual', reasoning: 'low', prompt: '',
  });
  const ui = within(container);
  fireEvent.click(ui.getByRole('button', { name: 'Profiles' }));
  fireEvent.click(ui.getByRole('button', { name: 'Edit Writer' }));
  const editor = within(within(document.body).getByRole('dialog'));
  const model = editor.getByRole<HTMLSelectElement>('combobox', { name: 'Model' });
  const effort = editor.getByRole<HTMLSelectElement>('combobox', { name: 'Effort' });
  const mode = editor.getByRole<HTMLSelectElement>('combobox', { name: 'Permission mode' });
  const chooseModel = (name: RegExp) => {
    const option = within(model).getByRole<HTMLOptionElement>('option', { name });
    fireEvent.change(model, { target: { value: option.value } });
  };
  chooseModel(/opus/i);
  expect(mode.value).toBe('manual');
  expect(effort.value).toBe('low');
  fireEvent.change(mode, { target: { value: 'acceptEdits' } });
  fireEvent.change(effort, { target: { value: 'medium' } });
  chooseModel(/sonnet/i);
  expect(mode.value).toBe('acceptEdits');
  expect(effort.value).toBe('medium');
  chooseModel(/haiku/i);
  expect(mode.value).toBe('acceptEdits');
  expect(effort.value).toBe('high');
  chooseModel(/GPT-5\.5/);
  expect(mode.value).toBe('auto-review');
  chooseModel(/sonnet/i);
  expect(mode.value).toBe('yolo');
  fireEvent.change(mode, { target: { value: 'manual' } });
  fireEvent.change(effort, { target: { value: 'low' } });
  chooseModel(/opus/i);
  fireEvent.click(editor.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(host.profiles.get(profile.id)).toMatchObject({
    model: 'opus', permissionMode: 'manual', reasoning: 'low',
  }));
});

it('keeps the choices of a profile whose model is gone when a replacement from the same provider is picked', async () => {
  const { container, host } = await createSettings({
    providerConfigs: { claude: claudeCatalogFixture(['sonnet'], ['low', 'high']) },
    savedProviderPermissionMode: { claude: 'yolo' },
  });
  const profile = await host.profiles.save({
    name: 'Writer', description: '', providerId: 'claude', model: 'retired',
    permissionMode: 'manual', reasoning: 'low', prompt: '',
  });
  const ui = within(container);
  fireEvent.click(ui.getByRole('button', { name: 'Profiles' }));
  fireEvent.click(ui.getByRole('button', { name: 'Edit Writer' }));
  const editor = within(within(document.body).getByRole('dialog'));
  const model = editor.getByRole<HTMLSelectElement>('combobox', { name: 'Model' });
  fireEvent.change(model, { target: { value: within(model).getByRole<HTMLOptionElement>('option', { name: /sonnet/i }).value } });
  expect(editor.getByRole<HTMLSelectElement>('combobox', { name: 'Permission mode' }).value).toBe('manual');
  fireEvent.click(editor.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(host.profiles.get(profile.id)).toMatchObject({
    model: 'sonnet', permissionMode: 'manual', reasoning: 'low',
  }));
});

it('shows the task location only while Experimental Chat is enabled and preserves it across toggles', async () => {
  const h = await createSettings({ enableExperimentalChat: false, taskFolderLocation: 'Work/Tasks' });
  const location = () => within(h.container).queryByRole<HTMLInputElement>('textbox', { name: 'Task folder location' });
  const toggle = async (on: boolean) => {
    const button = choice(h.container, 'settings.enableExperimentalChat.name', on);
    fireEvent.click(button);
    await controlChangeSettled(button);
  };
  expect(location()).toBeNull();
  await toggle(true);
  expect(location()?.value).toBe('Work/Tasks');
  await toggle(false);
  expect(location()).toBeNull();
  h.tab.update();
  expect(location()).toBeNull();
  await toggle(true);
  expect(location()?.value).toBe('Work/Tasks');
});

it('saves the new task location, keeps invalid drafts out of storage and clears to the default location', async () => {
  const h = await createSettings({ enableExperimentalChat: true });
  const ui = within(h.container);
  expect(ui.queryByRole('button', { name: 'Tasks' })).toBeNull();
  const toggle = ui.getByRole('group', { name: 'Experimental Chat' });
  const location = () => ui.getByRole<HTMLInputElement>('textbox', { name: 'Task folder location' });
  expect(toggle.closest('.setting-item')?.nextElementSibling).toBe(location().closest('.setting-item'));
  expect(location().placeholder).toBe('Claudian/Tasks');
  expect(ui.getByText(/Leave blank to use Claudian\/Tasks/)).toBeTruthy();
  expect(location().value).toBe('');
  expect(await axe(location().closest<HTMLElement>('.setting-item')!)).toHaveNoViolations();

  await h.host.app.vault.createFolder('Work');
  fireEvent.input(location(), { target: { value: '  work\\Client tasks/  ' } });
  fireEvent.blur(location());
  await waitFor(() => expect(h.settings.taskFolderLocation).toBe('Work/Client tasks'));
  expect((await h.storage.load()).taskFolderLocation).toBe('Work/Client tasks');
  h.tab.update();
  expect(location().value).toBe('Work/Client tasks');

  h.host.app.vault.getAllLoadedFiles = () => [createFile('Report.md')];
  for (const path of ['.claudian/tasks', 'Notes/.hidden', '../Other', '/tmp', 'Report.md', 'Report.md/Tasks', 'report.md/Tasks']) {
    fireEvent.input(location(), { target: { value: path } });
    expect(location().getAttribute('aria-invalid')).toBe('true');
    fireEvent.blur(location());
  }
  h.tab.update();
  expect(location().value).toBe('report.md/Tasks');
  expect(location().getAttribute('aria-invalid')).toBe('true');
  expect((await h.storage.load()).taskFolderLocation).toBe('Work/Client tasks');
  fireEvent.input(location(), { target: { value: '' } });
  expect(location().getAttribute('aria-invalid')).not.toBe('true');
  fireEvent.blur(location());
  await waitFor(() => expect(h.settings.taskFolderLocation).toBe(''));
  expect((await h.storage.load()).taskFolderLocation).toBe('');
});

it('renders the declarative settings surface and loads real skills only on first activation', async () => {
  const h = await createSettings();
  const [definition] = h.tab.getSettingDefinitions();
  expect(definition).toMatchObject({ name: 'Claudian', searchable: false });
  expect(h.container.querySelector('.claudian-settings')).not.toBeNull();
  expect(within(h.container).queryByText('Obsolete settings')).toBeNull();
  for (const name of ['general', 'providers', 'skills'] as const) {
    expect(within(h.container).getByRole('button', { name: t(`settings.tabs.${name}`) })).toBeDefined();
  }
  expect(within(h.container).queryByRole('button', { name: 'Projects' })).toBeNull();
  expect(h.getAdapter).not.toHaveBeenCalled();
  await h.vault.write('.agents/skills/local/SKILL.md', '---\nname: local\ndescription: Local skill\n---\nInstructions\n');
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.skills') }));
  expect(await within(h.container).findByText('local')).toBeDefined();
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.skills') }));
  expect(within(h.container).getAllByText('local')).toHaveLength(1);
  expect(h.getAdapter).toHaveBeenCalledTimes(1);
});

it.each([
  ['enableDualPane', 'common.on', 'common.off'],
  ['dualPaneSide', 'settings.dualPaneSide.right', 'settings.dualPaneSide.left'],
  ['autoScrollMode', 'settings.autoScrollMode.prompt', 'settings.autoScrollMode.always'],
] as const)('shows a %s change that settles after the panel was rebuilt', async (option, before, after) => {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const h = await createSettings({ enableDualPane: true, dualPaneSide: 'right', autoScrollMode: 'prompt' }, () => held);
  // The open tab outlives the rebuild too.
  if (option !== 'autoScrollMode') openDualOptions(h.container);
  const group = () => within(h.container).getByRole('group', { name: t(`settings.${option}.name`) });
  const pressed = () => within(group()).getByRole('button', { pressed: true }).textContent;
  const change = within(group()).getByRole('button', { name: t(after) });
  fireEvent.click(change);
  await vi.waitFor(() => expect(h.persist).toHaveBeenCalledTimes(1));
  h.tab.update();
  expect(pressed()).toBe(t(before));
  release();
  await controlChangeSettled(change);
  expect(pressed()).toBe(t(after));
  expect(within(h.container).queryByText(t('settings.dualPaneSide.name')) === null).toBe(option === 'enableDualPane');
  // The preview marks the same value as the buttons.
  fireEvent.focusIn(group());
  expect(h.container.querySelector('.claudian-display-preview [aria-current="true"]')!.textContent).toContain(t(after));
});

it('persists dual-pane changes before offering the side, keeping focus on the choice', async () => {
  const h = await createSettings({ enableDualPane: true });
  openDualOptions(h.container);
  expect(within(h.container).getByText(t('settings.dualPaneSide.name'))).toBeDefined();
  const off = choice(h.container, 'settings.enableDualPane.name', false);
  off.focus();
  fireEvent.click(off);
  await controlChangeSettled(off);
  expect(document.activeElement).toBe(choice(h.container, 'settings.enableDualPane.name', false));
  expect(within(h.container).queryByText(t('settings.dualPaneSide.name'))).toBeNull();
  expect((await h.storage.load()).enableDualPane).toBe(false);
  const on = choice(h.container, 'settings.enableDualPane.name', true);
  fireEvent.click(on);
  await controlChangeSettled(on);
  expect(within(h.container).getByText(t('settings.dualPaneSide.name'))).toBeDefined();
  expect((await h.storage.load()).enableDualPane).toBe(true);
});

it('persists the zen mode choice through the settings owner', async () => {
  const h = await createSettings();
  expect(h.settings.enableZenMode).toBe(true);
  const button = choice(h.container, 'settings.enableZenMode.name', false);
  fireEvent.click(button);
  await controlChangeSettled(button);
  expect(h.settings.enableZenMode).toBe(false);
  expect((await h.storage.load()).enableZenMode).toBe(false);
});

it('separates the options of single-pane and dual-pane chats into tabs that change no setting', async () => {
  const h = await createSettings();
  const ui = within(h.container);
  const tab = (name: string) => ui.getByRole('tab', { name });
  /** The options in the open panel, by the names their controls are exposed under. */
  const options = (name: string) => {
    expect(ui.getAllByRole('tab', { selected: true })).toEqual([tab(name)]);
    const panel = ui.getByRole('tabpanel', { name });
    expect(ui.getAllByRole('tabpanel')).toEqual([panel]);
    return within(panel).getAllByRole('group').map(group => document.getElementById(group.getAttribute('aria-labelledby')!)!.textContent);
  };
  const single = ['Show chat title', 'Show tab titles by default'];
  const dual = ['Enable dual-pane mode', 'Dual-pane side'];
  expect(options('Single')).toEqual(single);
  fireEvent.click(tab('Dual'));
  expect(options('Dual')).toEqual(dual);
  expect(await axe(h.container.querySelector<HTMLElement>('.claudian-settings-panes')!)).toHaveNoViolations();
  // One stop in the tab order, and arrow keys between the tabs.
  expect([tab('Single').tabIndex, tab('Dual').tabIndex]).toEqual([-1, 0]);
  tab('Dual').focus();
  for (const [key, name, shown] of [['ArrowLeft', 'Single', single], ['ArrowLeft', 'Dual', dual], ['Home', 'Single', single], ['End', 'Dual', dual], ['ArrowRight', 'Single', single]] as const) {
    fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(tab(name));
    expect(options(name)).toEqual(shown);
  }
  // Requested changes, since saving them would come later.
  expect(h.mutations).not.toHaveBeenCalled();
});

it('leaves out the dual-pane side when settings open with dual-pane mode off', async () => {
  const h = await createSettings({ enableDualPane: false });
  openDualOptions(h.container);
  const on = choice(h.container, 'settings.enableDualPane.name', true);
  expect(within(h.container).queryByText(t('settings.dualPaneSide.name'))).toBeNull();
  fireEvent.click(on);
  await controlChangeSettled(on);
  expect(within(h.container).getByRole('group', { name: t('settings.dualPaneSide.name') })).toBeDefined();
});

it.each([false, true])('persists the tab-title default, on by default, with automatic title generation %s', async enableAutoTitleGeneration => {
  const h = await createSettings({ enableAutoTitleGeneration });
  expect(h.settings.showTabTitlesByDefault).toBe(true);
  const button = choice(h.container, 'settings.showTabTitlesByDefault.name', false);
  fireEvent.click(button);
  await controlChangeSettled(button);
  expect(h.settings.showTabTitlesByDefault).toBe(false);
  expect((await h.storage.load()).showTabTitlesByDefault).toBe(false);
});

it('publishes display preferences only after persistence completes', async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let started!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  const h = await createSettings({ colorBlindFriendlyColors: false }, () => { started(); return gate; });
  const button = choice(h.container, 'settings.colorBlindFriendlyColors.name', true);
  fireEvent.click(button);
  try {
    await writing;
    expect(h.persist).toHaveBeenCalledTimes(1);
    expect(h.settings.colorBlindFriendlyColors).toBe(false);
  } finally { finish(); }
  await controlChangeSettled(button);
  expect(h.settings.colorBlindFriendlyColors).toBe(true);
  expect((await h.storage.load()).colorBlindFriendlyColors).toBe(true);
});

it('batches text changes and durably flushes the last draft on teardown', async () => {
  let published!: () => void;
  const lastDraftPublished = new Promise<void>(resolve => { published = resolve; });
  const h = await createSettings({}, undefined, settings => {
    if (settings.userName === 'Last edit') published();
  });
  const row = within(h.container).getByRole('textbox', { name: t('settings.userName.name') }).closest<HTMLElement>('.setting-item')!;
  const input = within(row).getByRole('textbox');
  vi.useFakeTimers();
  for (let index = 0; index < 20; index++) fireEvent.input(input, { target: { value: `Name ${index}` } });
  expect(h.persist).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  await h.mutations.mock.results.at(-1)!.value;
  expect(h.settings.userName).toBe('Name 19');
  expect(h.persist).toHaveBeenCalledTimes(1);
  // Keep the debounce clock frozen so only disposal can publish this draft.
  fireEvent.input(input, { target: { value: 'Last edit' } });
  h.dispose();
  await lastDraftPublished;
  expect(h.settings.userName).toBe('Last edit');
  expect((await h.storage.load()).userName).toBe('Last edit');
  expect(h.persist).toHaveBeenCalledTimes(2);
});

it('updates title eligibility from real provider catalogs after selection and catalog changes', async () => {
  const h = await createSettings({ enableAutoTitleGeneration: true, titleGenerationModel: '' });
  const ui = within(h.container);
  expect(ui.getByRole('status').textContent).toBe(t('settings.titleModel.unavailableWarning'));
  const menu = ui.getByRole<HTMLSelectElement>('combobox', { name: t('settings.titleModel.name') });
  expect(within(menu).queryByRole('option', { name: /Auto/ })).toBeNull();
  expect(menu.value).toBe('');
  expect(menu.options[0].disabled).toBe(true);
  expect(menu.required).toBe(true);
  expect(h.persist).not.toHaveBeenCalled();
  expect(await axe(menu.parentElement!)).toHaveNoViolations();
  fireEvent.change(menu, { target: { value: 'sonnet' } });
  await controlChangeSettled(menu);
  expect(ui.queryByRole('status')).toBeNull();
  expect((await h.storage.load()).titleGenerationModel).toBe('sonnet');
  updateClaudeProviderSettings(h.settings, { visibleModels: [] });
  h.tab.refreshModelOptions();
  expect(ui.getByRole('status').textContent).toBe(t('settings.titleModel.unavailableWarning'));
  updateClaudeProviderSettings(h.settings, { visibleModels: ['sonnet'] });
  h.tab.refreshModelOptions();
  expect(ui.queryByRole('status')).toBeNull();
  expect(await axe(menu.parentElement!)).toHaveNoViolations();
});

it('omits title guidance while automatic titles are disabled', async () => {
  const h = await createSettings();
  expect(within(h.container).getByRole('group', { name: t('settings.autoTitle.name') })).toBeDefined();
  expect(within(h.container).queryByRole('status')).toBeNull();
});

it('lazily initializes provider services once and reuses their settings without changing chat selection', async () => {
  const h = await createSettings({ locale: 'es' });
  const original = structuredClone(h.settings);
  for (const provider of h.providers) expect(provider.initialize).not.toHaveBeenCalled();
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.providers') }));
  expect(within(h.container).getByText('Cargando los ajustes de Claude Code…')).toBeDefined();
  await within(h.container).findByText('claude settings loaded');
  const first = within(h.container).getByText('claude settings loaded');
  fireEvent.click(within(h.container).getByRole('button', { name: 'Codex' }));
  await within(h.container).findByText('codex settings loaded');
  fireEvent.click(within(h.container).getByRole('button', { name: 'Claude Code' }));
  expect(within(h.container).getByText('claude settings loaded')).toBe(first);
  for (const provider of h.providers) {
    expect(provider.initialize).toHaveBeenCalledTimes(1);
    expect(provider.render).toHaveBeenCalledTimes(1);
  }
  expect(h.persist).not.toHaveBeenCalled();
  expect(h.settings).toEqual(original);
});

it.each([
  [new Error('Offline'), 'No se pudieron cargar los ajustes del proveedor: Offline'],
  [undefined, 'Los ajustes del proveedor no están disponibles.'],
])('localizes initialization errors while retaining provider diagnostics (%s)', async (failure, expected) => {
  const h = await createSettings({ locale: 'es' });
  h.providers[0].initialize.mockRejectedValueOnce(failure);
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.providers') }));
  expect(await within(h.container).findByText(expected)).toBeDefined();
});

it('shows each provider under its icon and name, and says which one is open and which are enabled', async () => {
  const h = await createSettings({ settingsProvider: 'claude', providerConfigs: { codex: { enabled: false } } });
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.providers') }));
  const tab = (name: string) => within(h.container).getByRole('button', { name });
  for (const [name, providerId] of [['Claude Code', 'claude'], ['Codex', 'codex']] as const) {
    expect(within(tab(name)).getByText(name)).toBeDefined();
    const icon = tab(name).querySelector('svg.claudian-provider-icon');
    expect(icon?.getAttribute('data-provider')).toBe(providerId);
    expect(icon?.getAttribute('viewBox')).toBe(ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.()?.viewBox);
  }
  const state = (name: string) => [tab(name).getAttribute('aria-pressed'), tab(name).getAttribute('aria-description')];
  expect([state('Claude Code'), state('Codex')]).toEqual([['true', t('common.on')], ['false', t('common.off')]]);
  fireEvent.click(tab('Codex'));
  const enable = await within(h.container).findByRole('button', { name: 'Enable codex' });
  expect([state('Claude Code'), state('Codex')]).toEqual([['false', t('common.on')], ['true', t('common.off')]]);
  fireEvent.click(enable);
  await controlChangeSettled(enable);
  expect(state('Codex')).toEqual(['true', t('common.on')]);
  expect(await axe(tab('Codex').parentElement!)).toHaveNoViolations();
});

it('updates a disabled provider surface from its committed enablement notification', async () => {
  const h = await createSettings({
    settingsProvider: 'codex', providerConfigs: { codex: { enabled: false } },
    enableAutoTitleGeneration: true, titleGenerationModel: 'openai-codex/gpt-5.5',
  });
  const titleModels = within(h.container).getByRole('combobox', { name: t('settings.titleModel.name') });
  expect(within(titleModels).queryByRole('option', { name: 'Codex: GPT-5.5' })).toBeNull();
  expect(within(h.container).getByRole('status').textContent).toBe(t('settings.titleModel.unavailableWarning'));
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.providers') }));
  const label = await within(h.container).findByText('codex settings loaded');
  const content = label.closest<HTMLElement>('.claudian-settings-provider-content')!;
  expect(content.classList.contains('claudian-settings-provider-content--disabled')).toBe(true);
  const enable = within(content).getByRole('button', { name: 'Enable codex' });
  fireEvent.click(enable);
  await controlChangeSettled(enable);
  expect(content.classList.contains('claudian-settings-provider-content--disabled')).toBe(false);
  expect((await h.storage.load()).providerConfigs.codex?.enabled).toBe(true);
  expect(h.notifications).toEqual(['codex']);
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.general') }));
  expect(within(titleModels).getByRole('option', { name: 'Codex: GPT-5.5', selected: true })).toBeDefined();
  expect(within(h.container).queryByRole('status')).toBeNull();
});


it.each(['success', 'failure'] as const)('retains hidden-command drafts when settings reopen before save %s', async phase => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  const h = await createSettings({ hiddenCommands: ['compact'] }, async () => {
    if (++writes === 1) {
      entered();
      await pending;
      if (phase === 'failure') throw new Error('Disk unavailable');
    }
  });
  fireEvent.click(within(h.container).getByRole('button', { name: t('settings.tabs.skills') }));
  const input = within(h.container).getByRole<HTMLTextAreaElement>('textbox', { name: t('settings.skills.hidden.name') });
  fireEvent.input(input, { target: { value: 'compact\nreview' } });
  fireEvent.blur(input);
  try {
    await started;
    expect(h.settings.hiddenCommands).toEqual(['compact']);
    h.tab.update();
    const reopened = within(h.container).getByRole<HTMLTextAreaElement>('textbox', { name: t('settings.skills.hidden.name') });
    expect(reopened.value).toBe('compact\nreview');
  } finally {
    release();
  }
  const saved = await h.tab['textEdits'].flush();
  expect(saved).toBe(phase === 'success');
  const reopened = within(h.container).getByRole<HTMLTextAreaElement>('textbox', { name: t('settings.skills.hidden.name') });
  expect(reopened.value).toBe('compact\nreview');
  expect(h.settings.hiddenCommands).toEqual(phase === 'success' ? ['compact', 'review'] : ['compact']);
  fireEvent.blur(reopened);
  expect(await h.tab['textEdits'].flush()).toBe(true);
  expect((await h.storage.load()).hiddenCommands).toEqual(['compact', 'review']);
  expect(writes).toBe(phase === 'success' ? 1 : 2);
});
