/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { setIcon, TFile, TFolder } from 'obsidian';

import { ComposerInfoRow } from '@/features/chat/composer/ComposerInfoRow';
import { LinkedContentController } from '@/features/chat/linked-content/LinkedContentController';
import { ProjectChip } from '@/features/chat/projects/ProjectChip';
import { createWelcomeElement } from '@/features/chat/rendering/WelcomeRenderer';
import { setLocale, t } from '@/i18n/i18n';

beforeAll(() => {

});

it('navigates linked-content choices with arrows, selects, and returns focus on Escape', async () => {
  const folders = ['Plans', 'Projects'].map(path => Object.assign(new TFolder(), { name: path, path }));
  const controller = new LinkedContentController({
    app: {
      vault: { getAbstractFileByPath: (path: string) => folders.find(folder => folder.path === path) ?? null },
      workspace: { getActiveFile: () => null },
    } as never,
    getExcludedTags: () => [],
    getCachedVaultFiles: () => [],
    getCachedVaultFolders: () => folders,
  });
  const container = document.body.createDiv();
  const welcome = createWelcomeElement(container, 'Hello');
  const view = within(welcome);

  try {
    controller.mountWelcome(welcome);
    const selector = view.getByRole('button', { name: 'None' });
    fireEvent.click(selector);
    const search = view.getByRole('combobox', { name: 'Linked content:' });
    expect(search.getAttribute('role')).toBe('combobox');
    expect(search.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(search);
    fireEvent.input(search, { target: { value: 'p' } });
    expect(search.getAttribute('aria-expanded')).toBe('true');

    const list = view.getByRole('listbox', { name: 'Linked content choices' });
    expect(search.getAttribute('aria-controls')).toBe(list.id);
    const activeChoice = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '');
    expect(activeChoice()).toBe(view.getByRole('option', { name: 'Plans. Plans' }));
    expect(view.getAllByRole('option')).toHaveLength(2);
    expect(view.getByRole('option', { name: 'Plans. Plans' }).getAttribute('aria-selected')).toBe('true');
    expect(view.getByRole('option', { name: 'Projects. Projects' }).getAttribute('aria-selected')).toBe('false');
    expect(await axe(welcome, {
      runOnly: ['label', 'aria-valid-attr-value', 'aria-roles', 'aria-required-parent', 'aria-required-children'],
    })).toHaveNoViolations();

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(activeChoice()).toBe(view.getByRole('option', { name: 'Projects. Projects' }));
    expect(document.activeElement).toBe(search);
    expect(view.getByRole('option', { name: 'Projects. Projects' }).getAttribute('aria-selected')).toBe('true');
    expect(view.getByRole('option', { name: 'Plans. Plans' }).getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(activeChoice()).toBe(view.getByRole('option', { name: 'Plans. Plans' }));
    expect(view.getByRole('option', { name: 'Plans. Plans' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.input(search, { target: { value: 'No matching content' } });
    expect(view.getByRole('listbox', { name: 'Linked content choices' })).toBeTruthy();
    expect(activeChoice()).toBeNull();
    fireEvent.input(search, { target: { value: '' } });
    expect(search.getAttribute('aria-expanded')).toBe('false');
    expect(search.hasAttribute('aria-controls')).toBe(false);
    expect(search.hasAttribute('aria-activedescendant')).toBe(false);
    fireEvent.input(search, { target: { value: 'p' } });
    expect(activeChoice()).toBe(view.getByRole('option', { name: 'Plans. Plans' }));
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(controller.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects' });
    expect(view.queryByRole('combobox', { name: 'Linked content:' })).toBeNull();
    expect(view.queryByRole('listbox')).toBeNull();
    expect(selector.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(selector);

    fireEvent.click(view.getByRole('button', { name: 'Projects' }));
    fireEvent.keyDown(view.getByRole('combobox', { name: 'Linked content:' }), { key: 'Escape' });
    expect(view.queryByRole('combobox', { name: 'Linked content:' })).toBeNull();
    expect(selector.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(selector);

    fireEvent.click(selector);
    expect(view.getByRole('combobox', { name: 'Linked content:' })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(view.queryByRole('combobox', { name: 'Linked content:' })).toBeNull();
    expect(selector.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(selector);
  } finally {
    controller.destroy();
    container.remove();
  }
});

it('loads linked-content choices a page at a time, keeps the linked choice active, and moves without rebuilding rows', async () => {
  const notes = Array.from({ length: 120 }, (_, index) => Object.assign(new TFile(), {
    path: `Notes/Note ${String(index).padStart(3, '0')}.md`,
    name: `Note ${String(index).padStart(3, '0')}.md`,
    basename: `Note ${String(index).padStart(3, '0')}`,
    extension: 'md',
  }));
  const controller = new LinkedContentController({
    app: {
      vault: { getAbstractFileByPath: (path: string) => notes.find(note => note.path === path) ?? null },
      workspace: { getActiveFile: () => null },
    } as never,
    getExcludedTags: () => [], getCachedVaultFiles: () => notes, getCachedVaultFolders: () => [],
  });
  const container = document.body.createDiv();
  const createElement = vi.spyOn(Document.prototype, 'createElement');
  const lowercase = vi.spyOn(String.prototype, 'toLocaleLowerCase');
  try {
    const welcome = createWelcomeElement(container, 'Hello');
    const view = within(welcome);
    controller.mountWelcome(welcome);
    controller.selectExplicit('Notes/Note 100.md');
    fireEvent.click(view.getByRole('button', { name: 'Note 100' }));
    const search = view.getByRole('combobox', { name: 'Linked content:' });
    lowercase.mockClear();
    fireEvent.input(search, { target: { value: 'note' } });
    // Choices are lowercased once per vault index snapshot, not on every keystroke.
    expect(lowercase.mock.calls.length).toBeLessThan(notes.length);

    const optionNames = () => view.getAllByRole('option').map(option => option.getAttribute('aria-label'));
    const activeChoice = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '');
    const name = (note: TFile) => `${note.basename}. ${note.path}`;
    // The first page of 50, led by the linked choice that sorts beyond it.
    expect(optionNames()).toEqual([name(notes[100]), ...notes.slice(0, 49).map(name)]);
    const linked = view.getByRole('option', { name: name(notes[100]) });
    expect(activeChoice()).toBe(linked);
    expect(linked.getAttribute('aria-selected')).toBe('true');
    expect(await axe(welcome, {
      runOnly: ['label', 'aria-valid-attr-value', 'aria-roles', 'aria-required-parent', 'aria-required-children'],
    })).toHaveNoViolations();

    // Arrows update only the rows they leave and enter.
    const rows = view.getAllByRole('option');
    const scrollIntoView = vi.spyOn(rows[1], 'scrollIntoView');
    createElement.mockClear();
    const mutations = new MutationObserver(() => undefined);
    mutations.observe(view.getByRole('listbox', { name: 'Linked content choices' }), { attributes: true, subtree: true });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    // Only the row left and the row entered change.
    expect(new Set(mutations.takeRecords().map(record => record.target))).toEqual(new Set([rows[0], rows[1]]));
    mutations.disconnect();
    expect(createElement).not.toHaveBeenCalled();
    // The same elements, not equal rebuilt ones.
    view.getAllByRole('option').forEach((row, index) => expect(row).toBe(rows[index]));
    expect(view.getAllByRole('option')).toHaveLength(rows.length);
    expect(activeChoice()).toBe(rows[1]);
    expect(rows[1].getAttribute('aria-selected')).toBe('true');
    expect(rows[1].classList.contains('is-selected')).toBe(true);
    expect(linked.getAttribute('aria-selected')).toBe('false');
    expect(linked.classList.contains('is-selected')).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(activeChoice()).toBe(linked);
    expect(rows[1].getAttribute('aria-selected')).toBe('false');

    // ArrowUp from the first row wraps to the last loaded row without loading the rest.
    createElement.mockClear();
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(activeChoice()).toBe(rows[49]);
    expect(createElement).not.toHaveBeenCalled();
    expect(optionNames()).toHaveLength(50);

    // Arrowing past the loaded rows appends the next page, keeping the loaded rows.
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(optionNames()).toHaveLength(100);
    view.getAllByRole('option').slice(0, 50).forEach((row, index) => expect(row).toBe(rows[index]));
    expect(activeChoice()).toBe(view.getByRole('option', { name: name(notes[49]) }));

    // Scrolling near the end of the loaded rows appends the rest; the linked choice is not repeated.
    const nearEnd = (list: HTMLElement) => Object.defineProperties(list, {
      clientHeight: { configurable: true, get: () => 300 },
      scrollHeight: { configurable: true, get: () => list.querySelectorAll('[role="option"]').length * 34 },
      scrollTop: { configurable: true, get: () => list.querySelectorAll('[role="option"]').length * 34 - 300 },
    });
    fireEvent.scroll(nearEnd(view.getByRole('listbox', { name: 'Linked content choices' })));
    expect(optionNames()).toEqual([name(notes[100]), ...notes.filter((_, index) => index !== 100).map(name)]);

    // Once everything is loaded, ArrowUp from the first row wraps to the last match.
    for (let step = 0; step < 50; step++) fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(activeChoice()).toBe(linked);
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(activeChoice()).toBe(view.getByRole('option', { name: name(notes[119]) }));
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(controller.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Notes/Note 119.md' });

    // A narrower query renders every match in sorted order.
    fireEvent.click(view.getByRole('button', { name: 'Note 119' }));
    const reopened = view.getByRole('combobox', { name: 'Linked content:' });
    fireEvent.input(reopened, { target: { value: 'note 11' } });
    expect(optionNames()).toEqual(notes.slice(110, 120).map(name));

    // A list replaced by a newer query ignores a scroll queued before the replacement.
    fireEvent.input(reopened, { target: { value: 'note' } });
    const replaced = nearEnd(view.getByRole('listbox', { name: 'Linked content choices' }));
    fireEvent.input(reopened, { target: { value: 'note 0' } });
    fireEvent.scroll(replaced);
    expect(optionNames()).toEqual(notes.slice(0, 50).map(name));
    expect(document.getElementById(reopened.getAttribute('aria-activedescendant') ?? '')).toBe(view.getAllByRole('option')[0]);
    // The live list still pages on from its own first page, and its rows stay addressable.
    fireEvent.scroll(nearEnd(view.getByRole('listbox', { name: 'Linked content choices' })));
    expect(optionNames()).toEqual(notes.slice(0, 100).map(name));
    for (let step = 0; step < 50; step++) fireEvent.keyDown(reopened, { key: 'ArrowDown' });
    expect(document.getElementById(reopened.getAttribute('aria-activedescendant') ?? ''))
      .toBe(view.getByRole('option', { name: name(notes[50]) }));
    // So does a cleared search, where Enter selects nothing.
    const cleared = nearEnd(view.getByRole('listbox', { name: 'Linked content choices' }));
    fireEvent.input(reopened, { target: { value: '' } });
    fireEvent.scroll(cleared);
    fireEvent.keyDown(reopened, { key: 'Enter' });
    expect(controller.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Notes/Note 119.md' });
  } finally {
    createElement.mockRestore();
    lowercase.mockRestore();
    controller.destroy();
    container.remove();
  }
});

it('localizes the controller-generated missing-content selector label', () => {
  const englishMissing = t('chat.linkedContent.missing');
  setLocale('zh-CN');
  const localizedMissing = t('chat.linkedContent.missing');
  expect(localizedMissing).not.toBe(englishMissing);
  const controller = new LinkedContentController({
    app: { vault: { getAbstractFileByPath: () => null }, workspace: { getActiveFile: () => null } } as never,
    getExcludedTags: () => [], getCachedVaultFiles: () => [], getCachedVaultFolders: () => [],
  });
  const container = document.body.createDiv();
  try {
    const welcome = createWelcomeElement(container, 'Hello');
    controller.mountWelcome(welcome);
    controller.selectExplicit('Missing/Plan.md');
    expect(within(welcome).getByRole('button', { name: `Plan.md · ${localizedMissing}` })).toBeDefined();
  } finally {
    controller.destroy();
    container.remove();
    setLocale('en');
  }
});

it.each(['Enter', 'Escape', 'ArrowDown', 'ArrowUp'])('leaves %s to an active IME composition in the linked-content search', async key => {
  const folders = ['Plans', 'Projects'].map(path => Object.assign(new TFolder(), { name: path, path }));
  const controller = new LinkedContentController({
    app: {
      vault: { getAbstractFileByPath: (path: string) => folders.find(folder => folder.path === path) ?? null },
      workspace: { getActiveFile: () => null },
    } as never,
    getExcludedTags: () => [], getCachedVaultFiles: () => [], getCachedVaultFolders: () => folders,
  });
  const container = document.body.createDiv();
  try {
    const welcome = createWelcomeElement(container, 'Hello');
    controller.mountWelcome(welcome);
    const view = within(welcome);
    fireEvent.click(view.getByRole('button', { name: 'None' }));
    const search = view.getByRole('combobox', { name: 'Linked content:' });
    fireEvent.input(search, { target: { value: 'p' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(view.getByRole('option', { name: 'Projects. Projects' }).getAttribute('aria-selected')).toBe('true');
    expect(fireEvent.keyDown(search, { key, isComposing: true })).toBe(true);
    expect(view.getByRole('combobox', { name: 'Linked content:' })).toBe(search);
    expect(view.getByRole('option', { name: 'Projects. Projects' }).getAttribute('aria-selected')).toBe('true');
    expect(controller.getSnapshot()).toEqual({ mode: 'auto-draft', path: null });
    expect(document.activeElement).toBe(search);
    expect(await axe(welcome, {
      runOnly: ['label', 'aria-valid-attr-value', 'aria-roles', 'aria-required-parent', 'aria-required-children'],
    })).toHaveNoViolations();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(controller.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects' });
  } finally { controller.destroy(); container.remove(); }
});


it.each(['main', 'remove'] as const)('keeps the linked-content %s button focused after the linked folder is renamed', async control => {
  const folder = Object.assign(new TFolder(), { name: 'Plans', path: 'Plans' });
  const controller = new LinkedContentController({
    app: { vault: { getAbstractFileByPath: (path: string) => path === folder.path ? folder : null },
      workspace: { getActiveFile: () => null } } as never,
    getExcludedTags: () => [], getCachedVaultFiles: () => [], getCachedVaultFolders: () => [folder],
  });
  const container = document.body.createDiv();
  const row = new ComposerInfoRow(container);
  const outside = document.body.createEl('button', { text: 'Outside', attr: { type: 'button' } });
  try {
    controller.selectExplicit('Plans');
    controller.mountInfoRow(row);
    const buttonName = (name: string) => control === 'main' ? `Linked content: ${name}` : `Remove Linked content: ${name}`;
    within(container).getByRole('button', { name: buttonName('Plans') }).focus();
    Object.assign(folder, { name: 'Roadmap', path: 'Roadmap' });
    controller.handleRenamed('Plans', 'Roadmap');
    expect(document.activeElement).toBe(within(container).getByRole('button', { name: buttonName('Roadmap') }));
    expect(controller.getSnapshot().path).toBe('Roadmap');
    expect(await axe(container)).toHaveNoViolations();
    outside.focus();
    controller.handleCreated('Roadmap');
    expect(document.activeElement).toBe(outside);
  } finally { controller.destroy(); row.destroy(); container.remove(); outside.remove(); }
});

it('keeps a draft project chip focused, with its project icon, after its project record is refreshed', async () => {
  const container = document.body.createDiv();
  const row = new ComposerInfoRow(container);
  let name = 'Launch';
  let icon: string | undefined;
  const project = () => ({ id: 'project', name, ...(icon ? { icon } : {}), instructions: '', memoryPath: 'Memory.md', createdAt: testDate().getTime(), isPinned: false, isArchived: false });
  const chipIcon = () => vi.mocked(setIcon).mock.calls
    .filter(([element]) => within(container).getByRole('button', { name: `Project: ${name}` }).contains(element)).at(-1)?.[1];
  const chip = new ProjectChip(row, {
    projects: { get: project, list: () => [project()] },
    conversation: { project: { projectId: 'project', isDraft: true, changeable: true }, selectProject: async () => {} },
  });
  try {
    chip.refresh();
    expect(chipIcon()).toBe('lucide-folder');
    within(container).getByRole('button', { name: 'Project: Launch' }).focus();
    name = 'Launch revised';
    icon = 'lucide-rocket';
    chip.refresh();
    expect(document.activeElement).toBe(within(container).getByRole('button', { name: 'Project: Launch revised' }));
    expect(chipIcon()).toBe('lucide-rocket');
    expect(await axe(container)).toHaveNoViolations();
  } finally { chip.destroy(); row.destroy(); container.remove(); }
});
