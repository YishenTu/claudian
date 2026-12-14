import type { ProviderId } from '../../types/provider';
import type { SlashCommandSource } from '../../types/settings';

export type ProviderCommandKind = 'command' | 'skill';
export type ProviderCommandScope = 'builtin' | 'vault' | 'user' | 'system' | 'runtime';

export interface ProviderCommandEntry {
  id: string;
  providerId: ProviderId;
  kind: ProviderCommandKind;
  name: string;
  description?: string;
  content: string;
  argumentHint?: string;
  allowedTools?: string[];
  model?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  context?: 'fork';
  agent?: string;
  hooks?: Record<string, unknown>;
  scope: ProviderCommandScope;
  source: SlashCommandSource;
  displayPrefix: string;
  insertPrefix: string;
}
