// @test-ci {"inputs":["src/style/components/composer-dropdown.css","src/style/components/chat-context.css"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';

import { axe } from '@test/helpers/accessibility';
import { createChatContextHarness } from '@test/helpers/features/chat/ChatContextPresenterHarness';
import { createFile, createFolder } from '@test/helpers/vaultEntries';
import { fireEvent, within } from '@testing-library/dom';
import type { TFile } from 'obsidian';

const AXE_RULES = { runOnly: ['label', 'aria-valid-attr-value', 'aria-roles', 'aria-required-parent', 'aria-required-children'] };

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** The picker a draft opens from its context row. */
function openPicker() {
  const h = createChatContextHarness({ entries: ['Plans', 'Projects'].map(createFolder) });
  const view = within(document.body);
  const link = view.getByRole('button', { name: 'Link content' });
  fireEvent.click(link);
  const search = view.getByRole('combobox', { name: 'Linked content:' });
  const choice = (name: string) => view.getByRole('option', { name: `${name}/` });
  return {
    h, view, link, search, choice,
    dialog: () => view.queryByRole('dialog', { name: 'Link content' }),
    activeChoice: () => document.getElementById(search.getAttribute('aria-activedescendant') ?? ''),
  };
}

it('announces an empty vault without exposing an empty list of choices', async () => {
  createChatContextHarness({});
  const view = within(document.body);
  fireEvent.click(view.getByRole('button', { name: 'Link content' }));
  const dialog = view.getByRole('dialog', { name: 'Link content' });
  expect(await axe(dialog, AXE_RULES)).toHaveNoViolations();
  expect(within(dialog).getByRole('status').textContent).toBe('No matching files or folders');
  expect(within(dialog).queryByRole('listbox')).toBeNull();
});

it('lists every choice at once, filters and moves by keyboard, and returns focus after choosing', async () => {
  const { h, view, link, search, choice, dialog, activeChoice } = openPicker();
  expect(document.activeElement).toBe(search);
  expect(link.getAttribute('aria-expanded')).toBe('true');
  expect(search.getAttribute('aria-controls')).toBe(view.getByRole('listbox', { name: 'Linked content choices' }).id);
  expect(view.getAllByRole('option')).toHaveLength(2);
  expect(activeChoice()).toBe(choice('Plans'));
  expect(await axe(dialog()!, AXE_RULES)).toHaveNoViolations();

  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(activeChoice()).toBe(choice('Projects'));
  expect(document.activeElement).toBe(search);
  expect([choice('Plans'), choice('Projects')].map(option => option.getAttribute('aria-selected'))).toEqual(['false', 'true']);
  fireEvent.keyDown(search, { key: 'ArrowUp' });
  expect(activeChoice()).toBe(choice('Plans'));
  fireEvent.input(search, { target: { value: 'No matching content' } });
  expect(view.queryAllByRole('option')).toEqual([]);
  expect(await axe(dialog()!, AXE_RULES)).toHaveNoViolations();
  expect(view.getByRole('status').textContent).toBe('No matching files or folders');
  expect(search.getAttribute('aria-expanded')).toBe('false');
  expect(activeChoice()).toBeNull();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(dialog()).not.toBeNull();

  fireEvent.input(search, { target: { value: 'proj' } });
  expect(search.getAttribute('aria-expanded')).toBe('true');
  expect(view.queryByRole('status')).toBeNull();
  expect(view.getAllByRole('option')).toEqual([choice('Projects')]);
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects' });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(view.getByRole('button', { name: 'Linked content: Projects' }));
  expect(document.activeElement!.getAttribute('aria-expanded')).toBe('false');
});

it('shows each filename once with its parent like @mentions, and searches the full path', async () => {
  const h = createChatContextHarness({ entries: [
    createFolder('Notes/Projects'), createFile('Plan.md'), createFile('Notes/Projects/Plan.md'),
    createFile('Archive/Plan.md'), createFile('Notes/Plan.pdf'),
  ] });
  const view = within(document.body);
  fireEvent.click(view.getByRole('button', { name: 'Link content' }));
  const option = (name: string) => view.getByRole('option', { name });
  expect(option('Plan.md').textContent).toBe('Plan.md');
  expect(option('Notes/Projects/').textContent).toBe('Projects/Notes');
  expect(option('Notes/Plan.pdf').textContent).toBe('Plan.pdfNotes');
  const style = document.head.createEl('style');
  style.textContent = ['chat-context', 'composer-dropdown']
    .map(name => readFileSync(`src/style/components/${name}.css`, 'utf8')).join('\n');
  onTestFinished(() => style.remove());
  const linked = 'Notes/Projects/Plan.md';
  expect(option(linked).textContent).toBe('Plan.mdNotes/Projects');
  const folder = () => option(linked).querySelector('.claudian-composer-dropdown-detail')!;
  expect(getComputedStyle(folder()).whiteSpace).toBe('nowrap');
  expect(option('Archive/Plan.md').textContent).toBe('Plan.mdArchive');
  const search = view.getByRole('combobox', { name: 'Linked content:' });
  fireEvent.input(search, { target: { value: 'projects/pl' } });
  expect(view.getAllByRole('option')).toEqual([option(linked)]);
  expect(getComputedStyle(folder()).whiteSpace).toBe('pre-wrap');
  expect(getComputedStyle(option(linked)).getPropertyValue('--no-tooltip').trim()).toBe('true');
  expect(await axe(view.getByRole('dialog'), AXE_RULES)).toHaveNoViolations();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'explicit-draft', path: linked });
  expect(view.getByRole('button', { name: `Linked content: ${linked}` }).textContent).toBe('Plan');
});

it('chooses by pointer', () => {
  const { h, choice, dialog } = openPicker();
  fireEvent.click(choice('Projects'));
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects' });
  expect(dialog()).toBeNull();
});

it.each([
  ['the search field', (search: HTMLElement) => search],
  ['the page, where Obsidian can leave focus', () => document.body],
])('closes on Escape from %s and returns focus, keeping the key from the host', (_case, target) => {
  const { h, link, search, dialog } = openPicker();
  // The view's own scope would cancel a running turn.
  const hostEscape = vi.fn();
  document.addEventListener('keydown', hostEscape);
  onTestFinished(() => document.removeEventListener('keydown', hostEscape));
  expect(fireEvent.keyDown(target(search), { key: 'Escape' })).toBe(false);
  expect(dialog()).toBeNull();
  expect(hostEscape).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(link);
  expect(link.getAttribute('aria-expanded')).toBe('false');
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'auto-draft', path: null });
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(hostEscape).toHaveBeenCalledTimes(1);
});

it('closes on Escape even when the host claimed the key first', () => {
  const claim = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener('keydown', claim, true);
  onTestFinished(() => window.removeEventListener('keydown', claim, true));
  const { search, dialog } = openPicker();
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(dialog()).toBeNull();
});

it('closes when the user presses or moves focus elsewhere, without pulling focus back', () => {
  const { link, search, view, dialog } = openPicker();
  const outside = document.body.createEl('button', { text: 'Outside', attr: { type: 'button' } });
  fireEvent.pointerDown(search);
  expect(dialog()).not.toBeNull();
  fireEvent.pointerDown(outside);
  expect(dialog()).toBeNull();
  fireEvent.click(link);
  view.getByRole('combobox', { name: 'Linked content:' });
  outside.focus();
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(outside);
});

it.each(['Enter', 'Escape', 'ArrowDown', 'ArrowUp'])('leaves %s to an active IME composition', key => {
  const { h, search, choice, dialog, activeChoice } = openPicker();
  fireEvent.input(search, { target: { value: 'p' } });
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(fireEvent.keyDown(search, { key, isComposing: true })).toBe(true);
  expect(dialog()).not.toBeNull();
  expect(activeChoice()).toBe(choice('Projects'));
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'auto-draft', path: null });
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Projects' });
});

it('reveals a linked choice further down the first page while keeping focus in the search field', () => {
  const notes = Array.from({ length: 30 }, (_, index) => createFile(`Notes/Plan ${index}.md`));
  const h = createChatContextHarness({ entries: notes });
  const view = within(document.body);
  const path = 'Notes/Plan 29.md';
  h.linkedContent.selectExplicit(path);
  const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
  fireEvent.click(view.getByRole('button', { name: `Linked content: ${path}` }));
  expect(document.activeElement).toBe(view.getByRole('combobox'));
  expect(reveal.mock.contexts).toContain(view.getByRole('option', { name: path, selected: true }));
});

it('loads linked-content choices a page at a time, keeps the linked choice active, and moves without rebuilding rows', async () => {
  const notes = Array.from({ length: 120 }, (_, index) => createFile(`Notes/Note ${String(index).padStart(3, '0')}.md`));
  const h = createChatContextHarness({ entries: notes });
  const view = within(document.body);
  const createElement = vi.spyOn(Document.prototype, 'createElement');
  const lowercase = vi.spyOn(String.prototype, 'toLocaleLowerCase');
  try {
    h.linkedContent.selectExplicit('Notes/Note 100.md');
    fireEvent.click(view.getByRole('button', { name: 'Linked content: Notes/Note 100.md' }));
    const search = view.getByRole('combobox', { name: 'Linked content:' });
    lowercase.mockClear();
    fireEvent.input(search, { target: { value: 'note' } });
    // Choices are lowercased once per vault index snapshot, not on every keystroke.
    expect(lowercase.mock.calls.length).toBeLessThan(notes.length);

    const optionNames = () => view.getAllByRole('option').map(option => option.getAttribute('aria-label'));
    const activeChoice = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '');
    const name = (note: TFile) => note.path;
    // The first page of 50, led by the linked choice that sorts beyond it.
    expect(optionNames()).toEqual([name(notes[100]), ...notes.slice(0, 49).map(name)]);
    const linked = view.getByRole('option', { name: name(notes[100]) });
    expect(activeChoice()).toBe(linked);
    expect(linked.getAttribute('aria-selected')).toBe('true');
    expect(linked.getAttribute('aria-current')).toBe('true');
    expect(await axe(view.getByRole('dialog', { name: 'Link content' }), {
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
    expect(linked.getAttribute('aria-current')).toBe('true');
    expect(rows[1].hasAttribute('aria-current')).toBe(false);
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
    expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Notes/Note 119.md' });

    // A narrower query renders every match in sorted order.
    fireEvent.click(view.getByRole('button', { name: 'Linked content: Notes/Note 119.md' }));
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
    // So does a cleared search, which lists everything again with the linked choice first and active.
    const superseded = nearEnd(view.getByRole('listbox', { name: 'Linked content choices' }));
    fireEvent.input(reopened, { target: { value: '' } });
    fireEvent.scroll(superseded);
    expect(optionNames()).toEqual([name(notes[119]), ...notes.slice(0, 49).map(name)]);
    fireEvent.keyDown(reopened, { key: 'Enter' });
    expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'explicit-draft', path: 'Notes/Note 119.md' });
  } finally {
    createElement.mockRestore();
    lowercase.mockRestore();
  }
});
