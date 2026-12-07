import type { SlashCommand } from '../../types';
import type {
  ProviderCommandCatalog,
  ProviderCommandDropdownConfig,
  ProviderCommandListContext,
} from './ProviderCommandCatalog';
import type { ProviderCommandEntry } from './ProviderCommandEntry';

export interface RuntimeCommandCatalogOptions {
  readonly dropdownConfig: ProviderCommandDropdownConfig;
  readonly projectEntry?: (command: SlashCommand) => ProviderCommandEntry;
}

function projectDefaultRuntimeEntry(
  command: SlashCommand,
  providerId: ProviderCommandDropdownConfig['providerId'],
): ProviderCommandEntry {
  return {
    agent: command.agent,
    allowedTools: command.allowedTools,
    argumentHint: command.argumentHint,
    content: command.content,
    context: command.context,
    description: command.description,
    disableModelInvocation: command.disableModelInvocation,
    displayPrefix: '/',
    hooks: command.hooks,
    id: command.id,
    insertPrefix: '/',
    kind: command.kind ?? 'command',
    model: command.model,
    name: command.name,
    providerId,
    scope: 'runtime',
    source: command.source ?? 'sdk',
    userInvocable: command.userInvocable,
  };
}

export class RuntimeCommandCatalog implements ProviderCommandCatalog {
  private readonly dropdownConfig: ProviderCommandDropdownConfig;

  constructor(private readonly options: RuntimeCommandCatalogOptions) {
    this.dropdownConfig = cloneDropdownConfig(options.dropdownConfig);
  }

  async listDropdownEntries(
    context: ProviderCommandListContext,
  ): Promise<ProviderCommandEntry[]> {
    // Runtime commands exist only as reported by a session or loader.
    const commands = context.commandSnapshot ?? [];
    const projectEntry = this.options.projectEntry
      ?? ((command: SlashCommand) => projectDefaultRuntimeEntry(command, this.dropdownConfig.providerId));
    return commands.map((command) => cloneProviderCommandEntry(
      projectEntry(cloneSlashCommand(command)),
    ));
  }

  getDropdownConfig(): ProviderCommandDropdownConfig {
    return cloneDropdownConfig(this.dropdownConfig);
  }
}

function cloneDropdownConfig(
  config: ProviderCommandDropdownConfig,
): ProviderCommandDropdownConfig {
  return {
    ...config,
    triggerChars: [...config.triggerChars],
  };
}

function cloneSlashCommand(command: SlashCommand): SlashCommand {
  return {
    ...command,
    ...(command.allowedTools ? { allowedTools: [...command.allowedTools] } : {}),
    ...(command.hooks ? { hooks: cloneRecord(command.hooks) } : {}),
  };
}

function cloneProviderCommandEntry(entry: ProviderCommandEntry): ProviderCommandEntry {
  return {
    ...entry,
    ...(entry.allowedTools ? { allowedTools: [...entry.allowedTools] } : {}),
    ...(entry.hooks ? { hooks: cloneRecord(entry.hooks) } : {}),
  };
}

function cloneRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, cloneValue(value)]),
  );
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (!value || typeof value !== 'object') return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return cloneRecord(value as Record<string, unknown>);
}
