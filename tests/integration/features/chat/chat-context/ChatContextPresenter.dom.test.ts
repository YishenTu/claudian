/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { createChatContextHarness } from '@test/helpers/features/chat/ChatContextPresenterHarness';
import { projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createFile, createFolder } from '@test/helpers/vaultEntries';
import { fireEvent, within } from '@testing-library/dom';
import { setIcon } from 'obsidian';

import { setLocale, t } from '@/i18n/i18n';

afterEach(() => {
  setLocale('en');
  document.body.replaceChildren();
});

const LINK = 'Link content';

it('shows the current project in a keyboard menu with pinned projects first and archived projects omitted', async () => {
  const h = createChatContextHarness({
    projects: [
      projectRecord({ id: 'alpha', name: 'Alpha' }),
      projectRecord({ id: 'old', name: 'Old', isArchived: true }),
      projectRecord({ id: 'zulu', name: 'Zulu', isPinned: true }),
    ],
    context: { phase: 'editable', projectId: 'alpha' },
  });
  const view = within(document.body);
  const project = view.getByRole('button', { name: 'Project: Alpha' });
  fireEvent.click(project);
  const menu = view.getByRole('menu', { name: 'Projects' });
  const items = within(menu).getAllByRole('menuitemradio');
  expect(items.map(item => item.textContent)).toEqual(['Zulu', 'Alpha', 'No project']);
  expect(within(menu).getByRole('menuitemradio', { checked: true })).toBe(items[1]);
  expect(document.activeElement).toBe(items[1]);
  expect(await axe(menu)).toHaveNoViolations();
  fireEvent.keyDown(items[1], { key: 'End' });
  expect(document.activeElement).toBe(items[2]);
  fireEvent.keyDown(items[2], { key: 'ArrowDown' });
  expect(document.activeElement).toBe(items[0]);
  fireEvent.click(items[0]);
  expect(document.activeElement).toBe(project);
  expect(project.getAttribute('aria-expanded')).toBe('false');
  h.presenter.refresh();
  expect(project.textContent).toBe('Zulu');
});

it.each(['project', 'link'])('toggles the %s picker even when the press returns focus to its trigger', kind => {
  const h = createChatContextHarness();
  const trigger = within(h.footerEl).getByRole('button', { name: kind === 'project' ? 'Project: No project' : LINK });
  const popup = () => within(document.body).queryByRole(kind === 'project' ? 'menu' : 'dialog');
  const press = () => {
    fireEvent.pointerDown(trigger);
    trigger.focus();
    fireEvent.click(trigger);
  };
  press();
  expect(popup()).not.toBeNull();
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  press();
  expect(popup()).toBeNull();
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  press();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(popup()).toBeNull();
  expect(document.activeElement).toBe(trigger);
  press();
  fireEvent.pointerDown(document.body);
  expect(popup()).toBeNull();
  press();
  fireEvent(window, new Event('resize'));
  expect(popup()).toBeNull();
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('switches directly between project and link pickers and closes on layout change', () => {
  const h = createChatContextHarness();
  const view = within(document.body);
  const project = view.getByRole('button', { name: 'Project: No project' });
  const link = view.getByRole('button', { name: LINK });
  const expanded = () => [project, link].map(button => button.getAttribute('aria-expanded'));
  fireEvent.click(project);
  expect(view.getByRole('menu', { name: 'Projects' })).toBeDefined();
  fireEvent.click(link);
  expect(expanded()).toEqual(['false', 'true']);
  expect(view.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(view.getByRole('combobox'));
  fireEvent.click(project);
  expect(expanded()).toEqual(['true', 'false']);
  expect(view.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(view.getByRole('menuitemradio', { name: 'No project', checked: true }));
  h.presenter.setPlacement({ kind: 'header', hostEl: document.body.createDiv() });
  expect(expanded()).toEqual(['false', 'false']);
  expect(view.queryByRole('menu')).toBeNull();
});

it('keeps the linked content button focused after the linked folder is renamed, without taking focus back', async () => {
  const folder = createFolder('Plans');
  const h = createChatContextHarness({ entries: [folder] });
  const row = within(h.footerEl);
  h.linkedContent.selectExplicit('Plans');
  row.getByRole('button', { name: 'Linked content: Plans' }).focus();

  h.entries.delete('Plans');
  Object.assign(folder, { name: 'Roadmap', path: 'Roadmap' });
  h.entries.set('Roadmap', folder);
  h.linkedContent.handleRenamed('Plans', 'Roadmap');
  const renamed = row.getByRole('button', { name: 'Linked content: Roadmap' });
  expect(document.activeElement).toBe(renamed);
  expect(await axe(h.footerEl)).toHaveNoViolations();

  const outside = document.body.createEl('button', { text: 'Outside', attr: { type: 'button' } });
  outside.focus();
  h.linkedContent.handleCreated('Roadmap');
  expect(document.activeElement).toBe(outside);
});

it('marks linked content that disappears, in the current language, until it returns', async () => {
  const note = createFile('Notes/Plan.md');
  const h = createChatContextHarness({ entries: [note] });
  h.linkedContent.lock(note.path);
  const button = () => within(h.footerEl).getByRole('button', { name: /Notes\/Plan\.md/ });
  expect(button().textContent).toBe('Plan');

  h.entries.delete(note.path);
  h.linkedContent.handleDeleted(note.path);
  expect(button().getAttribute('aria-label')).toBe('Linked content: Notes/Plan.md. Missing content');
  expect(button().textContent).toContain('Missing content');
  expect(button().classList.contains('claudian-chat-files--missing')).toBe(true);
  expect(await axe(h.footerEl)).toHaveNoViolations();
  setLocale('zh-CN');
  h.presenter.refresh();
  expect(t('chat.linkedContent.missing')).not.toBe('Missing content');
  expect(button().textContent).toContain(t('chat.linkedContent.missing'));
  setLocale('en');

  h.entries.set(note.path, note);
  h.linkedContent.handleCreated(note.path);
  expect(button().textContent).toBe('Plan');
  expect(button().classList.contains('claudian-chat-files--missing')).toBe(false);
});

it('offers to change the link only until the first turn captures it', () => {
  const note = createFile('Notes/Plan.md');
  const h = createChatContextHarness({ entries: [note] });
  const row = within(h.footerEl);
  const picker = () => within(document.body).queryByRole('dialog', { name: LINK });
  h.linkedContent.selectExplicit(note.path);
  fireEvent.click(row.getByRole('button', { name: 'Linked content: Notes/Plan.md' }));
  expect(picker()).not.toBeNull();

  // A choice made in a picker left open changes nothing once the turn has started.
  const submission = h.linkedContent.beginSubmission();
  fireEvent.click(within(picker()!).getByRole('button', { name: 'Remove link' }));
  expect(h.linkedContent.getSnapshot()).toEqual({ mode: 'submitting', path: note.path });
  expect(picker()).toBeNull();
  h.linkedContent.commitSubmission(submission);
  const linked = row.getByRole('button', { name: 'Linked content: Notes/Plan.md' });
  expect(linked.hasAttribute('aria-haspopup')).toBe(false);
});

it('shows no files control for a started chat without any', () => {
  const h = createChatContextHarness();
  const row = within(h.footerEl);
  expect(row.getByRole('button', { name: LINK })).toBeDefined();
  h.linkedContent.lock(undefined);
  expect(row.queryByRole('button', { name: LINK })).toBeNull();
  expect(row.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Project: No project']);
});

it('lists what the vault holds now each time the picker opens, and closes with its chat', () => {
  const h = createChatContextHarness({ entries: [createFolder('Stale')] });
  const link = within(h.footerEl).getByRole('button', { name: LINK });
  const options = () => within(document.body).queryAllByRole('option').map(option => option.getAttribute('aria-label'));
  fireEvent.click(link);
  expect(options()).toEqual(['Stale/']);
  fireEvent.click(link);
  expect(options()).toEqual([]);
  h.entries.clear();
  h.entries.set('Fresh', createFolder('Fresh'));
  fireEvent.click(link);
  expect(options()).toEqual(['Fresh/']);

  h.presenter.destroy();
  expect(options()).toEqual([]);
});

it('keeps the project button focused, with its icon, after its project is edited', async () => {
  const project = projectRecord({ id: 'launch', name: 'Launch' });
  const h = createChatContextHarness({ projects: [project], context: { projectId: 'launch', phase: 'editable' } });
  const button = (name: string) => within(h.footerEl).getByRole('button', { name: `Project: ${name}` });
  const icon = (name: string) => vi.mocked(setIcon).mock.calls.filter(([element]) => button(name).contains(element)).at(-1)?.[1];
  expect(icon('Launch')).toBe('lucide-folder');
  button('Launch').focus();
  h.projects.put({ ...project, name: 'Launch revised', icon: 'lucide-rocket' });
  h.presenter.refresh();
  expect(document.activeElement).toBe(button('Launch revised'));
  expect(icon('Launch revised')).toBe('lucide-rocket');
  expect(await axe(h.footerEl)).toHaveNoViolations();
});

it('gives a header title that does not fit the room of the folder icon, then of the files label', () => {
  const headerEl = document.body.createDiv();
  const h = createChatContextHarness({ entries: [createFile('Notes/Plan.md')], placement: { kind: 'header', hostEl: headerEl } });
  h.linkedContent.selectExplicit('Notes/Plan.md');
  const rowEl = within(headerEl).getByRole('group', { name: 'Chat context' });
  const titleEl = within(rowEl).getByRole('heading');
  const [hidesIcon, hidesLabel] = ['claudian-chat-context--no-icon', 'claudian-chat-context--no-label'];
  const dropped = () => [hidesIcon, hidesLabel].filter(cls => rowEl.classList.contains(cls));
  // jsdom has no layout: the title needs 100px, and gets what the two parts leave.
  let room = 0;
  Object.defineProperty(rowEl, 'offsetWidth', { value: 300 });
  Object.defineProperty(titleEl, 'scrollWidth', { value: 100 });
  Object.defineProperty(titleEl, 'clientWidth', {
    get: () => room + (rowEl.classList.contains(hidesIcon) ? 20 : 0) + (rowEl.classList.contains(hidesLabel) ? 50 : 0),
  });
  const shown: string[][] = [];
  for (room of [100, 80, 50, 30, 0]) {
    h.presenter.fit();
    shown.push(dropped());
  }
  expect(shown).toEqual([[], [hidesIcon], [hidesLabel], [hidesIcon, hidesLabel], [hidesIcon, hidesLabel]]);
  room = 100;
  h.presenter.fit();
  expect(dropped()).toEqual([]);
  room = 0;
  h.presenter.setPlacement({ kind: 'footer' });
  expect(dropped()).toEqual([]);
  // Nothing dropped is lost to assistive technology.
  expect(within(h.footerEl).getByRole('button', { name: 'Linked content: Notes/Plan.md' })).toBeDefined();
});
