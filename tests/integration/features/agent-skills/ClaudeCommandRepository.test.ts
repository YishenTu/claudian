import { parser } from '@lezer/markdown';
import { DesktopVault } from '@test/helpers/core/DesktopVault';

import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import { AgentSkillRollbackError, CLAUDE_COMMANDS_ROOT } from '@/features/agent-skills/AgentSkillRepository';
import {
  ClaudeCommandCollisionError,
  ClaudeCommandRepository,
  ClaudeCommandRevisionConflictError,
} from '@/features/agent-skills/ClaudeCommandRepository';
import { AgentSkillValidationError } from '@/features/agent-skills/validateAgentSkill';

const REVIEW_COMMAND = [
  '---',
  'description: Review a change',
  'argument-hint: "[file]"',
  'allowed-tools: [Read, Grep]',
  '---',
  'Review $ARGUMENTS carefully.',
  '',
].join('\n');

describe('ClaudeCommandRepository', () => {
  let vault: DesktopVault;
  let files: VaultFileAdapter;

  beforeEach(async () => {
    vault = await DesktopVault.create();
    files = vault.files;
    await vault.mkdir(CLAUDE_COMMANDS_ROOT);
  });

  afterEach(async () => {
    await vault.dispose();
  });

  function addCommand(relativePath: string, content: string): Promise<void> {
    return vault.write(`${CLAUDE_COMMANDS_ROOT}/${relativePath}`, content);
  }

  it('keeps a command beginning with indented Markdown code when only its description changes', async () => {
    const instructions = '    echo first\n    echo second';
    await addCommand('example.md', `---\ndescription: Original\n---\n${instructions}\n`);
    const owner = new ClaudeCommandRepository(files);
    const [loaded] = (await owner.list()).commands;

    expect(parser.parse(loaded.instructions).topNode.firstChild?.name).toBe('CodeBlock');
    await owner.update(loaded.name, loaded.revision, { name: loaded.name, description: 'Changed description', instructions: loaded.instructions });
    expect(await vault.read(`${CLAUDE_COMMANDS_ROOT}/example.md`)).toContain(`---\n${instructions}\n`);
    const [reloaded] = (await owner.list()).commands;
    expect(reloaded.description).toBe('Changed description');
    expect(reloaded.instructions).toBe(instructions);
  });

  it('preserves a leading Markdown list between horizontal rules when editing a command', async () => {
    const instructions = '---\n- Read the note\n- Summarize its key points\n---\nUse a short reply.';
    await addCommand('summary.md', `${instructions}\n`);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;

    expect(loaded.instructions).toBe(instructions);
    expect(loaded.frontmatter).toEqual({});
    await repository.update(loaded.name, loaded.revision, {
      name: loaded.name, description: 'Summarize a note', instructions: loaded.instructions,
    });
    const [reloaded] = (await repository.list()).commands;
    expect(reloaded.description).toBe('Summarize a note');
    expect(reloaded.instructions).toBe(instructions);
    expect(reloaded.frontmatter).toEqual({ description: 'Summarize a note' });
    expect(await vault.read(`${CLAUDE_COMMANDS_ROOT}/summary.md`)).toContain(`---\n${instructions}\n`);
  });

  it('returns an empty list when the commands folder is missing', async () => {
    await vault.remove(CLAUDE_COMMANDS_ROOT);
    await expect(new ClaudeCommandRepository(files).list()).resolves.toEqual({
      commands: [],
      diagnostics: [],
    });
  });

  it('lists markdown commands recursively with nested names and optional frontmatter', async () => {
    await addCommand('review.md', REVIEW_COMMAND);
    await addCommand('git/commit.md', 'Commit the staged changes.\n');
    await addCommand('git/deep/push.md', '---\ndescription: Push\n---\nPush it.\n');
    await addCommand('notes.txt', 'ignored');

    const result = await new ClaudeCommandRepository(files).list();

    expect(result.diagnostics).toEqual([]);
    expect(result.commands.map(command => [command.name, command.description, command.instructions])).toEqual([
      ['git/commit', '', 'Commit the staged changes.'],
      ['git/deep/push', 'Push', 'Push it.'],
      ['review', 'Review a change', 'Review $ARGUMENTS carefully.'],
    ]);
    expect(result.commands[2].filePath).toBe(`${CLAUDE_COMMANDS_ROOT}/review.md`);
    expect(result.commands[2].frontmatter).toMatchObject({ 'allowed-tools': ['Read', 'Grep'] });
    expect(result.commands[2].revision).toMatch(/^[a-f0-9]{64}$/);
  });

  it('preserves metadata when editing a UTF-8 BOM command', async () => {
    await addCommand('review.md', `\uFEFF${REVIEW_COMMAND}`);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;

    expect(loaded.description).toBe('Review a change');
    expect(loaded.instructions).toBe('Review $ARGUMENTS carefully.');
    await repository.update(loaded.name, loaded.revision, {
      name: loaded.name, description: 'Edited', instructions: 'Updated body',
    });
    const [reloaded] = (await repository.list()).commands;
    expect(reloaded.frontmatter).toMatchObject({ 'argument-hint': '[file]', 'allowed-tools': ['Read', 'Grep'] });
    expect(reloaded.instructions).toBe('Updated body');
  });

  it('keeps an unquoted multi-bracket argument hint as a string when editing a command', async () => {
    await addCommand('triage.md', '---\ndescription: Triage\nargument-hint: [pr-number] [priority] [assignee]\n---\nTriage $1.\n');
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;

    await repository.update(loaded.name, loaded.revision, {
      name: loaded.name, description: 'Triage a PR', instructions: loaded.instructions,
    });
    const [reloaded] = (await new ClaudeCommandRepository(files).list()).commands;
    expect(reloaded.frontmatter).toEqual({
      description: 'Triage a PR',
      'argument-hint': '[pr-number] [priority] [assignee]',
    });
  });

  it('keeps folded descriptions and nested metadata next to an unquoted argument hint', async () => {
    await addCommand('review.md', `---
description: >-
  Review a change
  and report risks.
argument-hint: [pr-number] [priority]
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: "./check.sh"
---
Review $1.`);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;
    expect(loaded.description).toBe('Review a change and report risks.');

    await repository.update(loaded.name, loaded.revision, {
      name: loaded.name, description: loaded.description, instructions: 'Updated body.',
    });
    const [reloaded] = (await repository.list()).commands;
    expect(reloaded.frontmatter).toEqual({
      description: loaded.description,
      'argument-hint': '[pr-number] [priority]',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }] },
    });
  });

  it('keeps unedited frontmatter under the preserve policy', async () => {
    await addCommand('review.md', REVIEW_COMMAND);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;

    const updated = await repository.update('review', loaded.revision, {
      name: 'review',
      description: 'Updated',
      instructions: 'Updated body.',
    });

    expect(updated.frontmatter).toMatchObject({
      description: 'Updated',
      'argument-hint': '[file]',
      'allowed-tools': ['Read', 'Grep'],
    });
    expect(updated.instructions).toBe('Updated body.');
  });

  it('writes only the description under the portable policy', async () => {
    await addCommand('review.md', REVIEW_COMMAND);
    const repository = new ClaudeCommandRepository(files, { frontmatterPolicy: 'portable' });
    const [loaded] = (await repository.list()).commands;

    const updated = await repository.update('review', loaded.revision, {
      name: 'review',
      description: 'Updated',
      instructions: 'Updated body.',
    });

    expect(updated.frontmatter).toEqual({ description: 'Updated' });
    const written = await vault.read(updated.filePath);
    expect(written).not.toContain('allowed-tools');
    expect(written).not.toContain('argument-hint');
  });

  it('writes no frontmatter block when nothing remains to store', async () => {
    await addCommand('plain.md', 'Plain body.\n');
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;

    const updated = await repository.update('plain', loaded.revision, {
      name: 'plain',
      description: '',
      instructions: 'New body.',
    });

    expect(await vault.read(updated.filePath)).toBe('New body.\n');
  });

  it.each([
    ['LF', '---\n---\nPrompt\n'],
    ['CRLF', '---\r\n---\r\nPrompt\r\n'],
  ])('keeps adjacent empty frontmatter delimiters out of the instructions (%s)', async (_label, source) => {
    await addCommand('empty.md', source);
    const repository = new ClaudeCommandRepository(files);

    const result = await repository.list();

    expect(result.diagnostics).toEqual([]);
    const [loaded] = result.commands;
    expect(loaded.frontmatter).toEqual({});
    expect(loaded.description).toBe('');
    expect(loaded.instructions).toBe('Prompt');

    await repository.update('empty', loaded.revision, {
      name: 'empty',
      description: '',
      instructions: 'Prompt',
    });
    expect(await vault.read(loaded.filePath)).toBe('Prompt\n');
  });

  it('treats a closing delimiter with trailing text as body instead of frontmatter', async () => {
    await addCommand('broken-close.md', '---\ndescription: test\n---suffix\nPrompt\n');
    const repository = new ClaudeCommandRepository(files);

    const result = await repository.list();

    expect(result.diagnostics).toEqual([]);
    const [loaded] = result.commands;
    expect(loaded.frontmatter).toEqual({});
    expect(loaded.description).toBe('');
    expect(loaded.instructions).toBe('---\ndescription: test\n---suffix\nPrompt');

    await repository.update('broken-close', loaded.revision, {
      name: 'broken-close',
      description: '',
      instructions: loaded.instructions,
    });
    expect(await vault.read(loaded.filePath)).toBe('---\ndescription: test\n---suffix\nPrompt\n');
  });

  it('accepts a closing delimiter at end of file', async () => {
    await addCommand('tail.md', '---\ndescription: test\n---');

    const result = await new ClaudeCommandRepository(files).list();

    expect(result.diagnostics).toEqual([]);
    expect(result.commands.map(command => [command.description, command.instructions])).toEqual([['test', '']]);
  });

  it.each<[string, string, string]>([
    ['LF-space', '---\ndescription: Example\nargument-hint: target\n--- \nPrompt', 'Prompt'],
    ['CRLF-tab', '---\r\ndescription: Example\r\nargument-hint: target\r\n---\t\r\nPrompt', 'Prompt'],
    ['padded-EOF', '---\ndescription: Example\nargument-hint: target\n--- \t', ''],
  ])('retains command metadata with a padded closing delimiter (%s)', async (_label, source, instructions) => {
    await addCommand('padded.md', source);

    const result = await new ClaudeCommandRepository(files).list();

    expect(result.diagnostics).toEqual([]);
    expect(result.commands.map(command => [
      command.description,
      command.frontmatter['argument-hint'],
      command.instructions,
    ])).toEqual([['Example', 'target', instructions]]);
    expect(await vault.read(`${CLAUDE_COMMANDS_ROOT}/padded.md`)).toBe(source);
  });

  it('renames into a nested path, prunes empty folders and rejects collisions', async () => {
    await addCommand('old/review.md', REVIEW_COMMAND);
    await addCommand('taken.md', 'Taken.\n');
    const repository = new ClaudeCommandRepository(files);
    const loaded = (await repository.list()).commands.find(command => command.name === 'old/review')!;

    await expect(repository.update('old/review', loaded.revision, {
      name: 'taken',
      description: 'Review a change',
      instructions: 'Body.',
    })).rejects.toBeInstanceOf(ClaudeCommandCollisionError);

    const renamed = await repository.update('old/review', loaded.revision, {
      name: 'team/review',
      description: 'Review a change',
      instructions: 'Body.',
    });

    expect(renamed.filePath).toBe(`${CLAUDE_COMMANDS_ROOT}/team/review.md`);
    expect(await vault.exists(`${CLAUDE_COMMANDS_ROOT}/old/review.md`)).toBe(false);
    expect(await vault.exists(`${CLAUDE_COMMANDS_ROOT}/old`)).toBe(false);
    expect(await vault.exists(CLAUDE_COMMANDS_ROOT)).toBe(true);
  });

  it('preserves the original command and revision when source removal fails, then retries the rename', async () => {
    await addCommand('old/review.md', REVIEW_COMMAND);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;
    const target = `${CLAUDE_COMMANDS_ROOT}/team/review.md`;
    const input = { name: 'team/review', description: 'Updated review', instructions: 'Updated body.' };
    const sourceFailure = new Error('generated source removal failure');
    const remove = vault.app.vault.adapter.remove.bind(vault.app.vault.adapter);
    const fault = vi.spyOn(vault.app.vault.adapter, 'remove').mockImplementation(async file => {
      if (file === loaded.filePath) throw sourceFailure;
      return remove(file);
    });
    let afterFailure;
    try {
      await expect(repository.update(loaded.name, loaded.revision, input)).rejects.toMatchObject({ cause: sourceFailure });
      afterFailure = {
        raw: await vault.read(loaded.filePath),
        targetExists: await vault.exists(target),
        reloaded: await new ClaudeCommandRepository(files).list(),
      };
    } finally {
      fault.mockRestore();
    }
    const retry = await repository.update(loaded.name, loaded.revision, input)
      .then(value => ({ value, error: null }), (error: unknown) => ({ value: null, error }));

    expect({ targetExists: afterFailure.targetExists, names: afterFailure.reloaded.commands.map(command => command.name), retryError: retry.error })
      .toEqual({ targetExists: false, names: ['old/review'], retryError: null });
    expect(afterFailure.raw).toBe(REVIEW_COMMAND);
    expect(afterFailure.reloaded).toEqual({ commands: [loaded], diagnostics: [] });
    expect(retry.value).toMatchObject({
      name: 'team/review', filePath: target, description: 'Updated review', instructions: 'Updated body.',
      frontmatter: { 'argument-hint': '[file]', 'allowed-tools': ['Read', 'Grep'] },
    });
    expect(await vault.exists(loaded.filePath)).toBe(false);
    expect(await vault.exists(`${CLAUDE_COMMANDS_ROOT}/old`)).toBe(false);
    expect((await new ClaudeCommandRepository(files).list()).commands).toEqual([retry.value]);
  });

  it('reports the leftover target and both failures when command rename rollback cannot remove it', async () => {
    await addCommand('old/review.md', REVIEW_COMMAND);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;
    const target = `${CLAUDE_COMMANDS_ROOT}/team/review.md`;
    const sourceFailure = new Error('generated source removal failure');
    const cleanupFailure = new Error('generated target cleanup failure');
    const remove = vault.app.vault.adapter.remove.bind(vault.app.vault.adapter);
    const fault = vi.spyOn(vault.app.vault.adapter, 'remove').mockImplementation(async file => {
      if (file === loaded.filePath) throw sourceFailure;
      if (file === target) throw cleanupFailure;
      return remove(file);
    });
    try {
      const failure = await repository.update(loaded.name, loaded.revision, {
        name: 'team/review', description: 'Updated review', instructions: 'Updated body.',
      }).catch((error: unknown) => error);
      expect(await vault.read(loaded.filePath)).toBe(REVIEW_COMMAND);
      expect(await vault.read(target)).toContain('Updated body.');
      const reloaded = await new ClaudeCommandRepository(files).list();
      expect(reloaded.commands.map(command => command.name)).toEqual(['old/review', 'team/review']);
      expect(reloaded.commands[0]).toEqual(loaded);
      expect(reloaded.commands[1]).toMatchObject({ description: 'Updated review', instructions: 'Updated body.',
        frontmatter: { 'argument-hint': '[file]', 'allowed-tools': ['Read', 'Grep'] } });
      expect(failure).toBeInstanceOf(AgentSkillRollbackError);
      expect(failure).toMatchObject({
        message: expect.stringContaining(target), cause: { cause: sourceFailure },
        rollbackErrors: [{ cause: cleanupFailure }],
      });
    } finally {
      fault.mockRestore();
    }
  });

  it('validates renamed segments but tolerates an unchanged legacy name', async () => {
    await addCommand('Legacy_Name.md', 'Body.\n');
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;

    await expect(repository.update('Legacy_Name', loaded.revision, {
      name: 'Other_Name',
      description: '',
      instructions: 'Body.',
    })).rejects.toBeInstanceOf(AgentSkillValidationError);

    const updated = await repository.update('Legacy_Name', loaded.revision, {
      name: 'Legacy_Name',
      description: 'Now described',
      instructions: 'Body.',
    });
    expect(updated.description).toBe('Now described');
  });

  it.each(['aux/review', 'team/lpt9'])(
    'rejects a device name in any renamed command segment: %s', async name => {
      await addCommand('review.md', REVIEW_COMMAND);
      const repository = new ClaudeCommandRepository(files);
      const [loaded] = (await repository.list()).commands;
      const original = await vault.snapshot();

      await expect(repository.update('review', loaded.revision, {
        name, description: 'Updated', instructions: 'Updated body.',
      })).rejects.toBeInstanceOf(AgentSkillValidationError);
      expect(await vault.snapshot()).toEqual(original);
    },
  );

  it('rejects stale updates and trashes only a current revision', async () => {
    await addCommand('review.md', REVIEW_COMMAND);
    const repository = new ClaudeCommandRepository(files);
    const [loaded] = (await repository.list()).commands;
    await vault.write(loaded.filePath, 'Changed elsewhere.\n');

    await expect(repository.update('review', loaded.revision, {
      name: 'review',
      description: 'Mine',
      instructions: 'Mine.',
    })).rejects.toBeInstanceOf(ClaudeCommandRevisionConflictError);
    await expect(repository.trash('review', loaded.revision))
      .rejects.toBeInstanceOf(ClaudeCommandRevisionConflictError);

    const [current] = (await repository.list()).commands;
    await repository.trash('review', current.revision);
    expect(vault.trashed).toEqual([`${CLAUDE_COMMANDS_ROOT}/review.md`]);
  });

  it('reports unreadable command files as diagnostics', async () => {
    await addCommand('good.md', 'Good.\n');
    await vault.mkdir(`${CLAUDE_COMMANDS_ROOT}/bad.md`);

    const result = await new ClaudeCommandRepository(files).list();

    expect(result.commands.map(command => command.name)).toEqual(['good']);
    expect(result.diagnostics).toEqual([]);

    const readFailure = new ClaudeCommandRepository({
      verifyManagedPath: vi.fn().mockResolvedValue(true),
      listManagedFolderEntries: vi.fn().mockResolvedValue([
        { path: `${CLAUDE_COMMANDS_ROOT}/broken.md`, type: 'file' },
      ]),
      readManagedFile: vi.fn().mockRejectedValue(new Error('unreadable')),
    } as unknown as VaultFileAdapter);
    await expect(readFailure.list()).resolves.toEqual({
      commands: [],
      diagnostics: [{ directoryPath: `${CLAUDE_COMMANDS_ROOT}/broken.md`, message: 'unreadable' }],
    });
  });
});

describe('ClaudeCommandRepository desktop listing', () => {
  it('keeps readable commands when a sibling link is dangling', async () => {
    const vault = await DesktopVault.create();
    try {
      await vault.write(`${CLAUDE_COMMANDS_ROOT}/good.md`, 'Good command.\n');
      await vault.write(`${CLAUDE_COMMANDS_ROOT}/nested/other.md`, 'Nested command.\n');
      await vault.symlink(`${CLAUDE_COMMANDS_ROOT}/broken`, vault.resolve('missing-target'));
      const result = await new ClaudeCommandRepository(vault.files).list();

      expect(result.commands.map(command => command.name)).toEqual(['good', 'nested/other']);
      expect(result.diagnostics).toEqual([expect.objectContaining({
        directoryPath: `${CLAUDE_COMMANDS_ROOT}/broken`,
      })]);
      expect(await vault.readlink(`${CLAUDE_COMMANDS_ROOT}/broken`)).toBe(vault.resolve('missing-target'));
      expect(await vault.read(`${CLAUDE_COMMANDS_ROOT}/good.md`)).toBe('Good command.\n');
    } finally { await vault.dispose(); }
  });
});
