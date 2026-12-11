import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';
import type { SlashCommand } from '@/core/types';

/** Built-in Rovo TUI commands handled via Claudian UI instead of slash text. */
export const ROVO_HIDDEN_COMMANDS: ReadonlySet<string> = new Set(['models']);

export function filterRovoCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  return commands.filter(command => !ROVO_HIDDEN_COMMANDS.has(command.name.toLowerCase()));
}

export class RovoCommandCatalog extends RuntimeCommandCatalog {
  constructor() {
    super({
      dropdownConfig: {
        providerId: 'rovo',
        triggerChars: ['/'],
      },
    });
  }
}
