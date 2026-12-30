import '@/providers';

import {
  BUILT_IN_COMMANDS,
  getBuiltInCommandsForDropdown,
} from '@/core/commands/builtInCommands';
import { SlashCommandSource } from '@/shared/composer-dropdown/SlashCommandSource';

describe('getBuiltInCommandsForDropdown - provider filtering', () => {

  it('excludes Codex-only commands for the Claude provider', () => {
    const commands = getBuiltInCommandsForDropdown('claude');
    expect(commands.length).toBe(BUILT_IN_COMMANDS.length - 2);
    expect(commands.map(c => c.name)).toContain('new');
    expect(commands.map(c => c.name)).toContain('sessions');
    expect(commands.map(c => c.name)).not.toContain('fast');
    expect(commands.map(c => c.name)).not.toContain('approve');
  });

  it('offers compact and side in the Antigravity dropdown alongside its other supported built-ins', () => {
    const source = new SlashCommandSource({ providerId: 'antigravity' });
    try {
      const items = source.load({ atInputStart: true, end: 1, query: '', start: 0, trigger: '/' }, new AbortController().signal);
      expect(items.map(item => item.label)).toEqual(['/compact', '/new', '/quick-chat', '/sessions', '/side']);
    } finally {
      source.destroy();
    }
  });

  it('returns only commands supported by codex capabilities', () => {
    const commands = getBuiltInCommandsForDropdown('codex');
    expect(commands.map(c => c.name)).toEqual([
      'new',
      'quick-chat',
      'approve',
      'compact',
      'sessions',
      'fast',
      'side',
    ]);
  });
});
