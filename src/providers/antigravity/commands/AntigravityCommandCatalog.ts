import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';
import type { SlashCommand } from '@/core/types';

/**
 * Built-in agy commands that cannot work over ACP: `plan` enters plan mode (Claudian has none);
 * the others start delegated, scheduled or background work that agy does not stream back; only a
 * live `invoke_subagent` arms transcript following, so their results surface only on reload.
 */
export const ANTIGRAVITY_HIDDEN_COMMANDS: ReadonlySet<string> = new Set(['boost', 'browser', 'plan', 'schedule', 'swarm', 'teamwork']);

export function filterAntigravityCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  return commands.filter(command => !ANTIGRAVITY_HIDDEN_COMMANDS.has(command.name.toLowerCase()));
}

export class AntigravityCommandCatalog extends RuntimeCommandCatalog {
  constructor() {
    super({
      dropdownConfig: {
        providerId: 'antigravity',
        triggerChars: ['/'],
      },
    });
  }
}
