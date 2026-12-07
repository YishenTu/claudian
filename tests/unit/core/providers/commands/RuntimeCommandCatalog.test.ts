import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';
import type { SlashCommand } from '@/core/types';

function createCatalog(): RuntimeCommandCatalog {
  return new RuntimeCommandCatalog({
    dropdownConfig: {
      providerId: 'pi',
      triggerChars: ['/'],
    },
    projectEntry: (command) => ({
      content: command.content,
      displayPrefix: '/',
      hooks: command.hooks,
      id: command.id,
      insertPrefix: '/',
      kind: command.kind ?? 'command',
      name: command.name,
      providerId: 'pi',
      scope: 'runtime',
      source: command.source ?? 'sdk',
    }),
  });
}

describe('RuntimeCommandCatalog', () => {
  it('defensively clones request snapshots on input and output', async () => {
    const catalog = createCatalog();
    const command: SlashCommand = {
      allowedTools: ['Read'],
      content: '',
      hooks: { nested: { value: 'original' } },
      id: 'pi:skill:test',
      kind: 'skill',
      name: 'test',
      source: 'sdk',
    };
    const snapshot = [command];
    const first = await catalog.listDropdownEntries({ commandSnapshot: snapshot });
    command.name = 'mutated input';
    command.allowedTools?.push('Write');
    (command.hooks?.nested as { value: string }).value = 'mutated input';

    expect(first).toEqual([
      expect.objectContaining({
        hooks: { nested: { value: 'original' } },
        kind: 'skill',
        name: 'test',
      }),
    ]);
    first[0].name = 'mutated output';
    (first[0].hooks?.nested as { value: string }).value = 'mutated output';
    expect(command.hooks).toEqual({ nested: { value: 'mutated input' } });
  });

  it('lists only what a request reported, in its order', async () => {
    const catalog = createCatalog();
    const first = { content: '', id: 'first', name: 'first' };
    const second = { content: '', id: 'second', name: 'second' };

    // Runtime commands have no discovery of their own.
    await expect(catalog.listDropdownEntries({})).resolves.toEqual([]);
    await expect(catalog.listDropdownEntries({
      commandSnapshot: [second, first],
    })).resolves.toEqual([
      expect.objectContaining({ id: 'second' }),
      expect.objectContaining({ id: 'first' }),
    ]);

    await expect(catalog.listDropdownEntries({ commandSnapshot: [] })).resolves.toEqual([]);
  });

  it('returns a defensive dropdown configuration', async () => {
    const catalog = createCatalog();
    const config = catalog.getDropdownConfig();
    config.triggerChars.push('@');

    expect(catalog.getDropdownConfig()).toEqual({
      providerId: 'pi',
      triggerChars: ['/'],
    });
  });
});
