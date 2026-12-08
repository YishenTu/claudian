import type { SlashCommand } from '../../types';
import type {
  ProviderCommandCatalog,
  ProviderCommandDropdownConfig,
  ProviderCommandListContext,
} from './ProviderCommandCatalog';
import type { ProviderCommandEntry } from './ProviderCommandEntry';

export interface RuntimeCommandCatalogOptions {
  readonly dropdownConfig: ProviderCommandDropdownConfig;
}

function projectRuntimeEntry(
  command: SlashCommand,
  providerId: ProviderCommandDropdownConfig['providerId'],
): ProviderCommandEntry {
  return {
    agent: command.agent,
    allowedTools: command.allowedTools && [...command.allowedTools],
    argumentHint: command.argumentHint,
    content: command.content,
    context: command.context,
    description: command.description,
    disableModelInvocation: command.disableModelInvocation,
    displayPrefix: '/',
    hooks: command.hooks && cloneRecord(command.hooks),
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

  constructor(options: RuntimeCommandCatalogOptions) {
    this.dropdownConfig = cloneDropdownConfig(options.dropdownConfig);
  }

  async listDropdownEntries(
    context: ProviderCommandListContext,
  ): Promise<ProviderCommandEntry[]> {
    // Runtime commands exist only as reported by a session or loader.
    const commands = context.commandSnapshot ?? [];
    return commands.map(command => projectRuntimeEntry(command, this.dropdownConfig.providerId));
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
