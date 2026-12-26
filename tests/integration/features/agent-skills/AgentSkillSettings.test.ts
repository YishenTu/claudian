/** @vitest-environment jsdom */
const actualModule0 = await vi.importActual<typeof fs>('node:fs/promises');
const actualModule1 = await vi.importActual<typeof fs>('node:fs/promises');
import * as fs from 'node:fs/promises';

import { axe } from '@test/helpers/accessibility';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';
import type { Mock } from 'vitest';

import { AgentSkillManagementCoordinator } from '@/features/agent-skills/AgentSkillManagementCoordinator';
import {
  AGENT_SKILLS_ROOT,
  AgentSkillRepository,
  CLAUDE_COMMANDS_ROOT,
  CLAUDE_SKILLS_ROOT,
  type SkillFrontmatterPolicy,
} from '@/features/agent-skills/AgentSkillRepository';
import { AgentSkillSettings } from '@/features/agent-skills/AgentSkillSettings';
import { ClaudeCommandRepository } from '@/features/agent-skills/ClaudeCommandRepository';
import { setLocale, t } from '@/i18n/i18n';

vi.mock('node:fs/promises', async () => {
  const actual = (await vi.importActual<typeof fs>('node:fs/promises'));
  return { ...actual, writeFile: vi.fn(actual.writeFile), readFile: vi.fn(actual.readFile) };
});

const vaults: DesktopVault[] = [];

async function createVault(): Promise<DesktopVault> {
  const vault = await DesktopVault.create();
  vaults.push(vault);
  await vault.mkdir(AGENT_SKILLS_ROOT);
  return vault;
}

async function setup(notify: () => Promise<void> = async () => undefined) {
  const vault = await createVault();
  const repository = new AgentSkillRepository(vault.files);
  const coordinator = new AgentSkillManagementCoordinator(repository, notify);
  const container = document.body.appendChild(document.createElement('div'));
  const settings = new AgentSkillSettings(container, coordinator, vault.app);
  return { vault, container, coordinator, repository, settings };
}

async function openAdd() {
  fireEvent.click(await screen.findByRole('button', { name: t('common.add') }));
  return screen.getByRole('dialog');
}

function fill(dialog: HTMLElement, name = 'shared-skill') {
  const controls = within(dialog);
  fireEvent.input(controls.getByRole('textbox', { name: t('settings.agentSkills.modal.name') }), { target: { value: name } });
  fireEvent.input(controls.getByRole('textbox', { name: t('settings.agentSkills.modal.description') }), { target: { value: 'Shared description' } });
  fireEvent.input(controls.getByRole('textbox', { name: t('settings.agentSkills.modal.instructions') }), { target: { value: 'Shared instructions' } });
}

function save(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole('button', { name: t('common.save') }));
}

beforeEach(() => { document.body.replaceChildren(); vi.clearAllMocks(); });
afterEach(async () => {
  vi.mocked(fs.writeFile).mockImplementation(actualModule0.writeFile);
  vi.mocked(fs.readFile).mockImplementation(actualModule0.readFile);
  await Promise.all(vaults.splice(0).map(vault => vault.dispose()));
});

describe('AgentSkillSettings', () => {
  it('creates a skill through named controls and preserves sibling settings', async () => {
    const { repository, container, settings } = await setup();
    const sibling = container.appendChild(document.createElement('p'));
    sibling.textContent = 'Provider setup remains visible';
    const dialog = await openAdd();
    fill(dialog);
    expect((await axe(dialog)).violations).toEqual([]);
    save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills).toEqual([expect.objectContaining({ name: 'shared-skill', instructions: 'Shared instructions' })]);
    expect(await screen.findByText('shared-skill')).toBeTruthy();
    await settings.render();
    expect(screen.getByText('Provider setup remains visible')).toBe(sibling);
  });

  it('admits one save while the skill write is pending and locks the captured editor fields', async () => {
    const { coordinator, repository } = await setup();
    const create = vi.spyOn(coordinator, 'create');
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const actualWrite = actualModule1.writeFile;
    vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => { await gate; await actualWrite(...args); });
    const dialog = await openAdd();
    fill(dialog);
    const button = within(dialog).getByRole('button', { name: t('common.save') }) as HTMLButtonElement;
    try {
      button.click();
      await waitFor(() => expect(fs.writeFile).toHaveBeenCalled());
      button.click();
      expect(create).toHaveBeenCalledTimes(1);
      expect(button.disabled).toBe(true);
      expect(within(dialog).getAllByRole('textbox').every(field => (field as HTMLInputElement).disabled)).toBe(true);
    } finally {
      finish();
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills.map(skill => skill.name)).toEqual(['shared-skill']);
    expect(Notice).not.toHaveBeenCalledWith(expect.stringContaining('already exists'));
  });

  it('unlocks the skill editor and retains its draft after a failed write so it can be retried', async () => {
    const { repository } = await setup();
    vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('Disk unavailable'));
    const dialog = await openAdd();
    fill(dialog);
    save(dialog);
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining('Failed to save shared skill:')));
    const button = within(dialog).getByRole('button', { name: t('common.save') }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(within(dialog).getAllByRole('textbox').every(field => !(field as HTMLInputElement).disabled)).toBe(true);
    expect(within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.instructions') })).toHaveProperty('value', 'Shared instructions');
    expect((await axe(dialog)).violations).toEqual([]);
    button.click();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills.map(skill => skill.name)).toEqual(['shared-skill']);
  });

  it.each([
    ['name', 'Shared_Skill', /lowercase/],
    ['description', '  ', /description is required/],
    ['instructions', '', /Instructions are required/],
  ] as const)('explains an invalid %s beside the field until it is edited', async (field, value, message) => {
    const { repository } = await setup();
    const dialog = await openAdd();
    fill(dialog);
    const input = within(dialog).getByRole('textbox', { name: t(`settings.agentSkills.modal.${field}`) });
    fireEvent.input(input, { target: { value } });
    save(dialog);
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toMatch(message);
    expect(alert.previousElementSibling).toBe(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect((await axe(dialog)).violations).toEqual([]);
    expect(Notice).not.toHaveBeenCalled();
    fireEvent.input(input, { target: { value: 'fixed' } });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills).toHaveLength(1);
  });

  it('explains an invalid field in the language of the interface', async () => {
    await setup();
    setLocale('de');
    onTestFinished(() => { setLocale('en'); });
    const dialog = await openAdd();
    fill(dialog, 'Shared_Skill');
    save(dialog);
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Der Name darf nur Kleinbuchstaben und Zahlen enthalten, getrennt durch einzelne Bindestriche');
  });

  it('shows the file a name saves to and keeps the description on one line', async () => {
    const { repository } = await setup();
    const dialog = await openAdd();
    fill(dialog, 'meeting-notes');
    expect(within(dialog).getByText('.agents/skills/meeting-notes')).toBeTruthy();
    expect(within(dialog).getByText('SKILL.md')).toBeTruthy();
    const description = within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.description') });
    expect(fireEvent.keyDown(description, { key: 'Enter' })).toBe(false);
    expect(fireEvent.keyDown(description, { key: 'Enter', isComposing: true })).toBe(true);
    fireEvent.input(description, { target: { value: 'Turns a transcript\n  into notes' } });
    save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills[0].description).toBe('Turns a transcript into notes');
  });

  it('reports a taken name in a notice when the editor was closed before the save failed', async () => {
    const { coordinator, repository } = await setup();
    await repository.create({ name: 'shared-skill', description: 'Existing', instructions: 'Original' });
    const create = coordinator.create.bind(coordinator);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(coordinator, 'create').mockImplementationOnce(async input => { await gate; return create(input); });
    const dialog = await openAdd(); fill(dialog); save(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: t('common.cancel') }));
    expect(screen.queryByRole('dialog')).toBeNull();
    resume();
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('A skill named "shared-skill" already exists.'));
  });

  it('preserves the draft if a loaded skill changes elsewhere', async () => {
    const { repository, settings } = await setup();
    const skill = await repository.create({ name: 'shared-skill', description: 'Shared description', instructions: 'Original' });
    await settings.render();
    fireEvent.click(screen.getByRole('button', { name: t('settings.agentSkills.edit', { name: 'shared-skill' }) }));
    const dialog = screen.getByRole('dialog');
    fill(dialog);
    await repository.update(skill.name, skill.revision, { ...skill, instructions: 'External change' });
    save(dialog);
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('This skill changed elsewhere; refresh before saving.'));
    expect((within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.instructions') }) as HTMLTextAreaElement).value).toBe('Shared instructions');
    expect((await repository.list()).skills[0].instructions).toBe('External change');
  });

  it('reports durable success separately from provider refresh failure', async () => {
    const { repository } = await setup(async () => { throw new Error('refresh unavailable'); });
    const dialog = await openAdd(); fill(dialog); save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(Notice).toHaveBeenCalledWith('Saved, but provider refresh failed.');
    expect((await repository.list()).skills[0].name).toBe('shared-skill');
  });

  it('keeps a colliding draft open without overwriting the existing skill', async () => {
    const { repository } = await setup();
    await repository.create({ name: 'shared-skill', description: 'Existing', instructions: 'Original' });
    const dialog = await openAdd(); fill(dialog); save(dialog);
    expect((await within(dialog).findByRole('alert')).textContent).toBe('A skill named "shared-skill" already exists.');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((await repository.list()).skills[0].instructions).toBe('Original');
  });

  it('hides private storage paths when saving fails', async () => {
    await setup();
    vi.mocked(fs.writeFile).mockRejectedValue(new Error('EACCES: /private/vault/.agents/skills/shared-skill/SKILL.md'));
    const dialog = await openAdd(); fill(dialog); save(dialog);
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining('Failed to save shared skill:')));
    expect((Notice as Mock).mock.calls.flat().join(' ')).not.toContain('/private/vault');
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('confirms a skill deletion once while its trash operation is pending', async () => {
    const { vault, repository, settings, coordinator } = await setup();
    await repository.create({ name: 'shared-skill', description: 'Shared', instructions: 'Instructions' });
    await settings.render();
    const trash = vi.spyOn(coordinator, 'trash');
    const adapter = vault.app.vault.adapter;
    const actualTrash = adapter.trashSystem.bind(adapter);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const trashSystem = vi.spyOn(adapter, 'trashSystem').mockImplementation(async path => {
      await pending;
      return actualTrash(path);
    });
    fireEvent.click(screen.getByRole('button', { name: t('common.delete') }));
    const dialog = screen.getByRole('dialog');
    const button = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: t('settings.agentSkills.delete.confirm'),
    });
    try {
      button.click();
      await waitFor(() => expect(trashSystem).toHaveBeenCalledTimes(1));
      expect(button.disabled).toBe(true);
      button.click();
    } finally {
      release();
    }
    await Promise.allSettled(trash.mock.results.map(result => result.value));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vault.trashed).toEqual(['.agents/skills/shared-skill']);
    expect((await repository.list()).skills).toEqual([]);
    expect((Notice as Mock).mock.calls.map(args => args[0])).toEqual([
      t('settings.agentSkills.deleted', { name: 'shared-skill' }),
    ]);
    expect(trash).toHaveBeenCalledTimes(1);
  });

  it('keeps the deletion confirmation retryable after trash fails', async () => {
    const { vault, repository, settings } = await setup();
    await repository.create({ name: 'shared-skill', description: 'Shared', instructions: 'Instructions' });
    await settings.render();
    vi.spyOn(vault.app.vault.adapter, 'trashSystem').mockRejectedValueOnce(new Error('Trash unavailable'));
    vi.spyOn(vault.app.vault.adapter, 'trashLocal').mockRejectedValueOnce(new Error('Trash unavailable'));
    fireEvent.click(screen.getByRole('button', { name: t('common.delete') }));
    const dialog = screen.getByRole('dialog');
    const button = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: t('settings.agentSkills.delete.confirm'),
    });
    button.click();
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining('Failed to move shared skill to trash:')));
    expect(button.disabled).toBe(false);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((await repository.list()).skills).toHaveLength(1);
    expect((await axe(dialog)).violations).toEqual([]);
    button.click();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills).toEqual([]);
  });

  it('shows diagnostics and confirms deletion of the entire package', async () => {
    const { vault, repository, settings } = await setup();
    await repository.create({ name: 'shared-skill', description: 'Shared', instructions: 'Instructions' });
    await vault.write('.agents/skills/broken/SKILL.md', '---\nname: broken\n---\nNo description\n');
    await vault.write('.agents/skills/shared-skill/scripts/run.py', 'example');
    await settings.render();
    expect(screen.getByText('.agents/skills/broken')).toBeTruthy();
    const skillRow = screen.getByText('shared-skill').closest('.claudian-sp-item') as HTMLElement;
    fireEvent.click(within(skillRow).getByRole('button', { name: t('common.delete') }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('The entire skill folder, including scripts, references, and assets, will be moved to trash.')).toBeTruthy();
    expect((await axe(dialog)).violations).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: t('settings.agentSkills.delete.confirm') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills).toEqual([]);
    expect(vault.trashed).toEqual(['.agents/skills/shared-skill']);
  });
});

describe('AgentSkillSettings repair of flagged packages', () => {
  it('fixes a flagged package from a prefilled dialog', async () => {
    const { vault, repository, settings } = await setup();
    await vault.write('.agents/skills/no-description/SKILL.md', '---\nname: no-description\n---\nExisting instructions\n');
    await settings.render();

    const row = screen.getByText('.agents/skills/no-description').closest('.claudian-agent-skills-diagnostic') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: t('settings.agentSkills.fix') }));
    const dialog = await screen.findByRole('dialog');
    expect(screen.getByRole('dialog', { name: t('settings.agentSkills.modal.titleFix') })).toBe(dialog);
    const controls = within(dialog);
    expect((controls.getByRole('textbox', { name: t('settings.agentSkills.modal.name') }) as HTMLInputElement).value).toBe('no-description');
    expect((controls.getByRole('textbox', { name: t('settings.agentSkills.modal.instructions') }) as HTMLTextAreaElement).value).toBe('Existing instructions');
    expect((await axe(dialog)).violations).toEqual([]);
    fireEvent.input(controls.getByRole('textbox', { name: t('settings.agentSkills.modal.description') }), { target: { value: 'Now described' } });
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const result = await repository.list();
    expect(result.diagnostics).toEqual([]);
    expect(result.skills).toEqual([expect.objectContaining({ name: 'no-description', description: 'Now described' })]);
    await waitFor(() => expect(screen.queryByText('.agents/skills/no-description')).toBeNull());
  });

  it.each([false, true])('only opens a loaded repair editor while its settings panel is active (disposed: %s)', async disposed => {
    const { vault, settings, coordinator } = await setup();
    await vault.write('.agents/skills/no-description/SKILL.md', '---\nname: no-description\n---\nExisting instructions\n');
    await settings.render();
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(fs.readFile).mockImplementationOnce(async (...args) => {
      entered();
      await pending;
      return actualModule0.readFile(...args);
    });
    const load = vi.spyOn(coordinator, 'readForRepair');
    const row = screen.getByText('.agents/skills/no-description').closest<HTMLElement>('.claudian-agent-skills-diagnostic')!;
    fireEvent.click(within(row).getByRole('button', { name: t('settings.agentSkills.fix') }));
    try {
      await reading;
      if (disposed) settings.dispose();
    } finally {
      release();
    }
    await load.mock.results[0].value;
    const dialog = screen.queryByRole('dialog', { name: t('settings.agentSkills.modal.titleFix') });
    try {
      expect(dialog === null).toBe(disposed);
      const descriptions = dialog ? within(dialog).getAllByRole<HTMLInputElement>('textbox').map(input => input.value) : [];
      expect(descriptions).toEqual(disposed ? [] : ['no-description', '', 'Existing instructions']);
      expect((await axe(dialog ?? row)).violations).toEqual([]);
    } finally {
      // Obsidian's existing window-capture Escape closes a modal opened by the live control.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    }
  });

  it('lists only flagged packages the user can fix or delete', async () => {
    const { vault, settings } = await setup();
    await vault.write('.agents/skills/fixable/SKILL.md', '---\nname: fixable\n---\nBody\n');
    await vault.mkdir('.agents/skills/odd/SKILL.md');
    await vault.write('.agents/skills/plain/SKILL.md', 'No frontmatter\n');
    await vault.mkdir('.agents/skills/empty');
    await settings.render();

    expect(screen.getByText('.agents/skills/fixable')).toBeTruthy();
    expect(screen.queryByText('.agents/skills/odd')).toBeNull();
    expect(screen.queryByText('.agents/skills/plain')).toBeNull();
    expect(screen.queryByText('.agents/skills/empty')).toBeNull();

    await vault.remove('.agents/skills/fixable');
    await settings.render();

    expect(screen.queryByText(t('settings.agentSkills.diagnosticsTitle'))).toBeNull();
  });

  it('keeps an externally repaired package when an older diagnostic is confirmed for deletion', async () => {
    const { vault, repository, settings } = await setup();
    await vault.write('.agents/skills/broken/SKILL.md', '---\nname: broken\n---\nBody\n');
    await settings.render();

    const row = screen.getByText('.agents/skills/broken').closest('.claudian-agent-skills-diagnostic') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: t('common.delete') }));
    const dialog = screen.getByRole('dialog');
    await vault.write('.agents/skills/broken/SKILL.md', '---\nname: broken\ndescription: Repaired externally\n---\nNew instructions\n');
    fireEvent.click(within(dialog).getByRole('button', { name: t('settings.agentSkills.delete.confirm') }));

    await waitFor(() => expect(Notice).toHaveBeenCalledWith('This skill changed elsewhere; refresh before saving.'));
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(vault.trashed).toEqual([]);
    expect((await repository.list()).skills[0]).toMatchObject({ name: 'broken', instructions: 'New instructions' });
    expect((await axe(dialog)).violations).toEqual([]);
  });

  it('moves a flagged package to trash after confirmation', async () => {
    const { vault, settings } = await setup();
    await vault.write('.agents/skills/broken/SKILL.md', '---\nname: broken\n---\nBody\n');
    await settings.render();

    const row = screen.getByText('.agents/skills/broken').closest('.claudian-agent-skills-diagnostic') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: t('common.delete') }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: t('settings.agentSkills.delete.confirm') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vault.trashed).toEqual(['.agents/skills/broken']);
  });
});

describe('AgentSkillSettings with Claude commands and frontmatter policies', () => {
  async function setupClaude(frontmatterPolicy: SkillFrontmatterPolicy) {
    const vault = await createVault();
    const files = vault.files;
    const repository = new AgentSkillRepository(files, {
      root: CLAUDE_SKILLS_ROOT,
      frontmatterPolicy,
      readPolicy: 'lenient',
    });
    const commands = new ClaudeCommandRepository(files, { frontmatterPolicy });
    const coordinator = new AgentSkillManagementCoordinator(repository, async () => undefined, commands);
    await vault.mkdir(CLAUDE_SKILLS_ROOT);
    await vault.mkdir(CLAUDE_COMMANDS_ROOT);
    const container = document.body.appendChild(document.createElement('main'));
    const settings = new AgentSkillSettings(container, coordinator, vault.app);
    return { vault, container, repository, commands, settings };
  }

  function addSkillWithTools(vault: DesktopVault) {
    return vault.write(
      `${CLAUDE_SKILLS_ROOT}/reviewer/SKILL.md`,
      '---\nname: reviewer\ndescription: Reviews\nallowed-tools: [Read]\n---\nReview it\n',
    );
  }

  const commandSource = '---\ndescription: Deploy app\nargument-hint: "[env]"\n---\nDeploy $ARGUMENTS\n';

  it('keeps unedited frontmatter when saving before sync', async () => {
    const { vault, repository, settings } = await setupClaude('preserve');
    await addSkillWithTools(vault);
    await settings.render();

    fireEvent.click(screen.getByRole('button', { name: t('settings.agentSkills.edit', { name: 'reviewer' }) }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText(/will be removed/)).toBeNull();
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills[0].frontmatter).toMatchObject({ 'allowed-tools': ['Read'] });
  });

  it('warns and removes other frontmatter when saving after sync', async () => {
    const { vault, repository, settings } = await setupClaude('portable');
    await addSkillWithTools(vault);
    await settings.render();

    fireEvent.click(screen.getByRole('button', { name: t('settings.agentSkills.edit', { name: 'reviewer' }) }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/allowed-tools/)).toBeTruthy();
    expect((await axe(dialog)).violations).toEqual([]);
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills[0].frontmatter).toEqual({ name: 'reviewer', description: 'Reviews' });
  });

  it('lists commands and converts one into a skill that keeps its frontmatter before sync', async () => {
    const { vault, repository, commands, settings } = await setupClaude('preserve');
    await vault.write(`${CLAUDE_COMMANDS_ROOT}/ops/Deploy.md`, commandSource);
    await settings.render();

    expect(screen.getByText('/ops/Deploy')).toBeTruthy();
    expect((await axe(document.querySelector('main')!)).violations).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: t('settings.skills.commands.convert') }));
    const dialog = screen.getByRole('dialog');
    const name = within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.name') }) as HTMLInputElement;
    expect(name.value).toBe('ops-deploy');
    expect(within(dialog).getByText('.claude/commands/ops/Deploy.md')).toBeTruthy();
    expect(within(dialog).getByText('.claude/skills/ops-deploy')).toBeTruthy();
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [skill] = (await repository.list()).skills;
    expect(skill).toMatchObject({ name: 'ops-deploy', description: 'Deploy app', instructions: 'Deploy $ARGUMENTS' });
    expect(skill.frontmatter).toMatchObject({ 'argument-hint': '[env]' });
    expect((await commands.list()).commands).toEqual([]);
    expect(vault.trashed).toEqual([`${CLAUDE_COMMANDS_ROOT}/ops/Deploy.md`]);
    await waitFor(() => expect(screen.queryByText('/ops/Deploy')).toBeNull());
    expect(screen.getByText('ops-deploy')).toBeTruthy();
  });

  it('strips command frontmatter when converting after sync', async () => {
    const { vault, repository, settings } = await setupClaude('portable');
    await vault.write(`${CLAUDE_COMMANDS_ROOT}/deploy.md`, commandSource);
    await settings.render();

    fireEvent.click(screen.getByRole('button', { name: t('settings.skills.commands.convert') }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/argument-hint/)).toBeTruthy();
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await repository.list()).skills[0].frontmatter).toEqual({ name: 'deploy', description: 'Deploy app' });
  });

  it('keeps the command when conversion collides with an existing skill', async () => {
    const { vault, commands, settings } = await setupClaude('preserve');
    await addSkillWithTools(vault);
    await vault.write(`${CLAUDE_COMMANDS_ROOT}/reviewer.md`, commandSource);
    await settings.render();

    fireEvent.click(screen.getByRole('button', { name: t('settings.skills.commands.convert') }));
    const dialog = screen.getByRole('dialog');
    save(dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe('A skill named "reviewer" already exists.');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((await commands.list()).commands.map(command => command.name)).toEqual(['reviewer']);
  });

  it('opens the editor from anywhere on a skill or command row except its actions', async () => {
    const { vault, container, settings } = await setupClaude('preserve');
    await addSkillWithTools(vault);
    await vault.write(`${CLAUDE_COMMANDS_ROOT}/ship.md`, '---\ndescription: Ships it\n---\nShip\n');
    await settings.render();
    expect((await axe(container)).violations).toEqual([]);

    const row = (text: string) => screen.getByText(text).closest<HTMLElement>('.claudian-sp-item')!;
    for (const [target, name] of [
      [screen.getByText('Reviews'), 'reviewer'], [row('Reviews'), 'reviewer'],
      [screen.getByText('Ships it'), 'ship'], [row('Ships it'), 'ship'],
    ] as const) {
      fireEvent.click(target);
      const dialogs = screen.getAllByRole('dialog');
      expect(dialogs).toHaveLength(1);
      expect((within(dialogs[0]).getByRole('textbox', { name: t('settings.agentSkills.modal.name') }) as HTMLInputElement).value).toBe(name);
      fireEvent.click(within(dialogs[0]).getByRole('button', { name: t('common.cancel') }));
    }

    fireEvent.click(screen.getAllByRole('button', { name: t('common.delete') })[0]);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows where a nested command is, and where a new name moves it', async () => {
    const { vault, commands, settings } = await setupClaude('preserve');
    await vault.write(`${CLAUDE_COMMANDS_ROOT}/ops/deploy.md`, commandSource);
    await settings.render();
    fireEvent.click(screen.getByRole('button', { name: t('settings.agentSkills.edit', { name: '/ops/deploy' }) }));
    const dialog = screen.getByRole('dialog');
    const file = () => [within(dialog).queryByText('.claude/commands/ops'), within(dialog).queryByText('deploy.md')].map(Boolean);
    expect(file()).toEqual([true, true]);
    const name = within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.name') });
    fireEvent.input(name, { target: { value: 'team/web/ship' } });
    expect(file()).toEqual([false, false]);
    expect(within(dialog).getByText('.claude/commands/team/web')).toBeTruthy();
    expect(within(dialog).getByText('ship.md')).toBeTruthy();
    save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await commands.list()).commands.map(command => command.filePath)).toEqual(['.claude/commands/team/web/ship.md']);
  });

  it('edits a command description without touching its other frontmatter before sync', async () => {
    const { vault, commands, settings } = await setupClaude('preserve');
    await vault.write(`${CLAUDE_COMMANDS_ROOT}/deploy.md`, commandSource);
    await settings.render();

    fireEvent.click(screen.getByRole('button', { name: t('settings.agentSkills.edit', { name: '/deploy' }) }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('deploy.md')).toBeTruthy();
    const instructions = within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.instructions') });
    fireEvent.focus(instructions);
    expect(instructions.getAttribute('aria-description')).toBe('Required instructions for this command');
    expect(within(dialog).getByText('Required instructions for this command')).toBeTruthy();
    fireEvent.input(
      within(dialog).getByRole('textbox', { name: t('settings.agentSkills.modal.description') }),
      { target: { value: 'Ship it' } },
    );
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [command] = (await commands.list()).commands;
    expect(command.frontmatter).toEqual({ description: 'Ship it', 'argument-hint': '[env]' });
  });
});
