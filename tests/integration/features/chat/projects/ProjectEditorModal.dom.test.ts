/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { App, getIconIds, Notice, setIcon } from 'obsidian';

import { ProjectMemoryPathInvalidError, ProjectMemoryPathTakenError, type ProjectRecord, TaskNoteConflictError } from '@/core/types';
import { createProject, editProject, type ProjectUIHost } from '@/features/chat/projects/projectActions';
import { t } from '@/i18n/i18n';



const record: ProjectRecord = {
  id: 'project-1', name: 'Launch', instructions: 'Keep the memory current.',
  memoryPath: '.claudian/projects/launch/MEMORY.md', isPinned: false, isArchived: false, createdAt: 1,
};

function host() {
  const projects = {
    create: vi.fn(async ({ name, instructions }: { name: string; instructions: string }) => (
      { ...record, id: 'created', name, instructions }
    )),
    update: vi.fn().mockResolvedValue(undefined),
    readMemory: vi.fn(async () => ({ content: '# Launch\n', revision: 'r0', modifiedAt: null })),
  };
  const app = new App();
  return { app, projects, ui: { app, projects } as unknown as ProjectUIHost };
}

function field(dialog: HTMLElement, name: string): HTMLInputElement {
  return within(dialog).getByRole('textbox', { name }) as HTMLInputElement;
}

beforeEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

it('creates a project with long instructions and runs the follow-up once it exists', async () => {
  const projectHost = host();
  const afterCreate = vi.fn().mockResolvedValue(undefined);
  createProject(projectHost.ui, { run: afterCreate, failureMessage: 'move failed' });
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleNew') });
  expect(document.activeElement).toBe(field(dialog, t('chat.projects.editor.name')));
  expect((await axe(dialog)).violations).toEqual([]);
  expect(field(dialog, t('chat.projects.editor.memoryPath')).value).toBe('.claudian/projects/project/MEMORY.md');

  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));
  expect(Notice).toHaveBeenCalledWith(t('chat.projects.editor.nameRequired'));
  expect(projectHost.projects.create).not.toHaveBeenCalled();

  const instructions = 'Always cite the spec. '.repeat(2_000);
  fireEvent.input(field(dialog, t('chat.projects.editor.name')), { target: { value: '  Launch  ' } });
  fireEvent.input(field(dialog, t('chat.projects.editor.instructions')), { target: { value: instructions } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(projectHost.projects.create).toHaveBeenCalledWith({
    name: 'Launch', instructions, memoryPath: '.claudian/projects/launch/MEMORY.md',
  });
  await waitFor(() => expect(afterCreate).toHaveBeenCalledWith(expect.objectContaining({ id: 'created' })));
});

it('keeps the editor open when saving fails', async () => {
  const projectHost = host();
  projectHost.projects.update.mockRejectedValueOnce(new Error('disk full'));
  editProject(projectHost.ui, record);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });

  expect(field(dialog, t('chat.projects.editor.name')).value).toBe('Launch');
  expect(field(dialog, t('chat.projects.editor.instructions')).value).toBe('Keep the memory current.');
  fireEvent.input(field(dialog, t('chat.projects.editor.instructions')), { target: { value: 'Revised instructions' } });
  fireEvent.keyDown(field(dialog, t('chat.projects.editor.name')), { key: 'Enter' });

  await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('chat.projects.errors.update')));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(projectHost.projects.update).toHaveBeenCalledWith('project-1', {
    instructions: 'Revised instructions',
  });
});

it('shows the memory path once, with Open beside it, and opens the memory file from the editor', async () => {
  const projectHost = host();
  editProject(projectHost.ui, record);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });

  const pathField = within(dialog).getByRole('textbox', { name: t('chat.projects.editor.memoryPath') }) as HTMLInputElement;
  expect(pathField.value).toBe(record.memoryPath);
  expect(within(dialog).queryByText(record.memoryPath)).toBeNull();
  const openButton = within(dialog).getByRole('button', { name: t('chat.projects.editor.openMemory') });
  expect(openButton.closest('.setting-item')).toBe(pathField.closest('.setting-item'));
  expect((await axe(dialog)).violations).toEqual([]);
  fireEvent.click(openButton);

  expect(screen.getByRole('dialog', { name: t('chat.projects.memory.title', { name: 'Launch' }) })).toBeTruthy();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  await waitFor(() => expect(projectHost.projects.readMemory).toHaveBeenCalledWith('project-1'));
});

it('locks the fields while a save is in flight and unlocks them when it fails', async () => {
  const projectHost = host();
  let fail!: () => void;
  projectHost.projects.update.mockImplementationOnce(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error('disk full'));
  }));
  editProject(projectHost.ui, record);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });
  const name = field(dialog, t('chat.projects.editor.name'));
  const instructions = field(dialog, t('chat.projects.editor.instructions'));
  const path = field(dialog, t('chat.projects.editor.memoryPath'));
  const save = within(dialog).getByRole('button', { name: t('common.save') }) as HTMLButtonElement;

  fireEvent.click(save);
  expect(projectHost.projects.update).toHaveBeenCalledTimes(1);
  expect(name.disabled).toBe(true);
  expect(instructions.disabled).toBe(true);
  expect(path.disabled).toBe(true);
  expect(save.disabled).toBe(true);

  fail();
  await waitFor(() => expect(Notice).toHaveBeenCalledWith(t('chat.projects.errors.update')));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(name.disabled).toBe(false);
  expect(instructions.disabled).toBe(false);
  expect(path.disabled).toBe(false);
  expect(save.disabled).toBe(false);
});

it('follows the name with the default memory path until the path is edited', async () => {
  const projectHost = host();
  createProject(projectHost.ui);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleNew') });
  const name = field(dialog, t('chat.projects.editor.name'));
  const path = field(dialog, t('chat.projects.editor.memoryPath'));

  fireEvent.input(name, { target: { value: 'Alpha' } });
  expect(path.value).toBe('.claudian/projects/alpha/MEMORY.md');
  fireEvent.input(name, { target: { value: 'Alpha Beta!' } });
  expect(path.value).toBe('.claudian/projects/alpha-beta/MEMORY.md');
  fireEvent.input(name, { target: { value: '' } });
  expect(path.value).toBe('.claudian/projects/project/MEMORY.md');

  fireEvent.input(path, { target: { value: 'Work/Alpha.md' } });
  fireEvent.input(name, { target: { value: 'Gamma' } });
  expect(path.value).toBe('Work/Alpha.md');
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(projectHost.projects.create).toHaveBeenCalledWith({ name: 'Gamma', instructions: '', memoryPath: 'Work/Alpha.md' });
});

it('offers and saves a portable default memory directory for a reserved project name', async () => {
  const projectHost = host();
  createProject(projectHost.ui);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleNew') });

  fireEvent.input(field(dialog, t('chat.projects.editor.name')), { target: { value: 'CON' } });
  expect(field(dialog, t('chat.projects.editor.memoryPath')).value)
    .toBe('.claudian/projects/project-con/MEMORY.md');
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(projectHost.projects.create).toHaveBeenCalledWith({
    name: 'CON', instructions: '', memoryPath: '.claudian/projects/project-con/MEMORY.md',
  });
});

it('saves a custom memory path normalized, appending a missing .md extension', async () => {
  const projectHost = host();
  createProject(projectHost.ui);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleNew') });

  fireEvent.input(field(dialog, t('chat.projects.editor.name')), { target: { value: 'Launch' } });
  fireEvent.input(field(dialog, t('chat.projects.editor.memoryPath')), { target: { value: ' /Work//Plans/Launch ' } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(projectHost.projects.create).toHaveBeenCalledWith({
    name: 'Launch', instructions: '', memoryPath: 'Work/Plans/Launch.md',
  });
});

it.each(['../outside.md', 'Work/', '', 'C:/Docs/MEMORY.md', 'Work/what?.md'])(
  'blocks saving the invalid memory path %o with a message on the field until it is fixed',
  async (invalid) => {
    const projectHost = host();
    createProject(projectHost.ui);
    const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleNew') });
    const path = field(dialog, t('chat.projects.editor.memoryPath'));
    fireEvent.input(field(dialog, t('chat.projects.editor.name')), { target: { value: 'Launch' } });
    expect(within(dialog).queryByRole('alert')).toBeNull();

    fireEvent.input(path, { target: { value: invalid } });
    fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

    const alert = within(dialog).getByRole('alert');
    expect(alert.textContent).toBe(t('chat.projects.editor.memoryPathInvalid'));
    expect(path.getAttribute('aria-invalid')).toBe('true');
    expect(path.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
    expect(projectHost.projects.create).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((await axe(dialog)).violations).toEqual([]);

    fireEvent.input(path, { target: { value: 'Launch.md' } });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(path.getAttribute('aria-invalid')).not.toBe('true');
    fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(projectHost.projects.create).toHaveBeenCalledWith({ name: 'Launch', instructions: '', memoryPath: 'Launch.md' });
  },
);

it.each([
  [new ProjectMemoryPathTakenError('Work/MEMORY.md'), 'chat.projects.editor.memoryPathTaken'],
  [new TaskNoteConflictError('Work/Task.md'), 'chat.projects.errors.taskNoteConflict'],
] as const)('explains on the field why a project memory path is in use (%s)', async (error, message) => {
  const projectHost = host();
  projectHost.projects.create.mockRejectedValueOnce(error);
  createProject(projectHost.ui);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleNew') });
  const path = field(dialog, t('chat.projects.editor.memoryPath'));
  fireEvent.input(field(dialog, t('chat.projects.editor.name')), { target: { value: 'Launch' } });
  fireEvent.input(path, { target: { value: error.path } });

  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe(t(message, { path: error.path }));
  expect(path.getAttribute('aria-invalid')).toBe('true');
  expect(path.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  expect(path.disabled).toBe(false);
  expect(Notice).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect((await axe(dialog)).violations).toEqual([]);

  fireEvent.input(path, { target: { value: 'Work/Launch.md' } });
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

it('explains on the field a memory path the project service refuses and keeps the editor open', async () => {
  const projectHost = host();
  projectHost.projects.update.mockRejectedValueOnce(new ProjectMemoryPathInvalidError('Work/con.md'));
  editProject(projectHost.ui, record);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });
  const path = field(dialog, t('chat.projects.editor.memoryPath'));

  fireEvent.input(path, { target: { value: 'Work/con.md' } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe(t('chat.projects.editor.memoryPathInvalid'));
  expect(path.getAttribute('aria-invalid')).toBe('true');
  expect(path.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  expect(Notice).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBe(dialog);
});

it('prefills the memory path on edit, keeps it when the name changes, and saves a new path as a move', async () => {
  const projectHost = host();
  editProject(projectHost.ui, { ...record, memoryPath: 'launch.md' });
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });
  const path = field(dialog, t('chat.projects.editor.memoryPath'));
  expect(path.value).toBe('launch.md');
  expect((await axe(dialog)).violations).toEqual([]);

  fireEvent.input(field(dialog, t('chat.projects.editor.name')), { target: { value: 'Launch v2' } });
  expect(path.value).toBe('launch.md');
  fireEvent.input(path, { target: { value: 'Work/Launch.md' } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(projectHost.projects.update).toHaveBeenCalledWith('project-1', {
    name: 'Launch v2', memoryPath: 'Work/Launch.md',
  });
});

it('explains on the field a move that would replace another file and keeps the editor open', async () => {
  const projectHost = host();
  projectHost.projects.update.mockRejectedValueOnce(new ProjectMemoryPathTakenError('Work/Launch.md'));
  editProject(projectHost.ui, record);
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });

  fireEvent.input(field(dialog, t('chat.projects.editor.memoryPath')), { target: { value: 'Work/Launch.md' } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));

  expect((await within(dialog).findByRole('alert')).textContent)
    .toBe(t('chat.projects.editor.memoryPathTaken', { path: 'Work/Launch.md' }));
  expect(Notice).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBe(dialog);
});


it('keeps a case-only memory path edit in the update patch', async () => {
  const projectHost = host();
  editProject(projectHost.ui, { ...record, memoryPath: 'Work/Launch.md' });
  const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });
  fireEvent.input(field(dialog, t('chat.projects.editor.memoryPath')), { target: { value: 'Work/launch.md' } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  expect(projectHost.projects.update).toHaveBeenCalledWith(record.id, { memoryPath: 'Work/launch.md' });
});

it('loads the icon grid a page at a time as it scrolls, keeps the chosen icon shown, and searches every icon', async () => {
  const label = (index: number) => `icon-${String(index).padStart(3, '0')}`;
  // Obsidian returns icon ids unsorted.
  const iconIds = Array.from({ length: 300 }, (_, index) => `lucide-${label((index * 7) % 300)}`);
  vi.mocked(getIconIds).mockReturnValue(iconIds);
  const compare = vi.spyOn(String.prototype, 'localeCompare');
  try {
    editProject(host().ui, { ...record, icon: 'lucide-icon-250' });
    const dialog = screen.getByRole('dialog', { name: t('chat.projects.editor.titleEdit') });
    fireEvent.click(within(dialog).getByRole('button', { name: t('chat.projects.editor.iconButton', { icon: 'icon-250' }) }));
    const panel = within(dialog).getByRole('dialog', { name: t('chat.projects.editor.iconPicker') });
    const search = within(panel).getByRole('searchbox', { name: t('chat.projects.editor.iconSearch') });
    const cells = () => within(panel).getAllByRole('button');
    const cellNames = () => cells().map(cell => cell.getAttribute('aria-label'));
    const drawnInPanel = () => vi.mocked(setIcon).mock.calls.filter(([element]) => panel.contains(element)).length;
    // jsdom has no layout: give the scrolling grid a 220px viewport over its content.
    const grid = cells()[0].parentElement!;
    let scrollTop = 0;
    Object.defineProperties(grid, {
      clientHeight: { configurable: true, get: () => 220 },
      scrollHeight: { configurable: true, get: () => Math.ceil(cells().length / 8) * 36 },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
    });
    const scrollTo = (top: number) => { scrollTop = top; fireEvent.scroll(grid); };

    // The first page, with the chosen icon from a later page pinned after the default folder.
    const firstPage = [t('chat.projects.editor.iconDefault'), 'icon-250', ...Array.from({ length: 94 }, (_, index) => label(index))];
    expect(cellNames()).toEqual(firstPage);
    expect(drawnInPanel()).toBe(96);
    const chosen = within(panel).getByRole('button', { name: 'icon-250' });
    expect(chosen.getAttribute('aria-pressed')).toBe('true');
    expect(chosen.tabIndex).toBe(0);
    expect(await axe(panel, { runOnly: ['label', 'aria-valid-attr-value', 'aria-allowed-attr', 'button-name'] })).toHaveNoViolations();

    // Scrolling within the loaded rows loads nothing; nearing their end appends the next page.
    scrollTo(50);
    expect(drawnInPanel()).toBe(96);
    const shown = cells();
    scrollTo(12 * 36 - 220);
    // The first page keeps its elements; the next page is appended rather than rebuilt.
    cells().slice(0, 96).forEach((cell, index) => expect(cell).toBe(shown[index]));
    expect(cellNames().slice(96)).toEqual(Array.from({ length: 96 }, (_, index) => label(94 + index)));
    expect(drawnInPanel()).toBe(192);

    // Arrow keys past the loaded cells load the next page too.
    cells()[191].focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(drawnInPanel()).toBe(288);
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: label(197) }));
    // The grid keeps one tab stop, now on the focused cell.
    expect(cells().filter(cell => cell.tabIndex === 0)).toEqual([document.activeElement]);
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'icon-299' }));
    // Every icon once, the chosen one not repeated where it sorts.
    expect(cellNames()).toEqual([...firstPage, ...Array.from({ length: 205 }, (_, index) => label(94 + index)).filter(name => name !== 'icon-250'), 'icon-299']);
    scrollTo(10_000);
    expect(drawnInPanel()).toBe(301);

    // Search filters every icon, not just the pages shown, and sorts nothing again.
    compare.mockClear();
    fireEvent.input(search, { target: { value: 'ICON-29' } });
    expect(cellNames()).toEqual(Array.from({ length: 10 }, (_, index) => label(290 + index)));
    // New results start at their top, not at the previous scroll depth.
    expect(grid.scrollTop).toBe(0);
    expect(compare).not.toHaveBeenCalled();
    // A broad query keeps the chosen icon shown, after the first match that Enter picks.
    fireEvent.input(search, { target: { value: 'icon' } });
    expect(cellNames().slice(0, 3)).toEqual(['icon-000', 'icon-250', 'icon-001']);
    expect(cellNames()).toHaveLength(96);
    fireEvent.input(search, { target: { value: 'icon-1' } });
    expect(cellNames()).toHaveLength(96);
    expect(cellNames().slice(0, 2)).toEqual(['icon-100', 'icon-101']);
    scrollTo(12 * 36 - 220);
    expect(cellNames()).toHaveLength(100);
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'icon-100' }));
  } finally {
    compare.mockRestore();
    vi.mocked(getIconIds).mockRestore();
  }
});
