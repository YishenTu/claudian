import { getBuiltInCommandsForDropdown } from '@/core/commands/builtInCommands';
import { normalizeArgumentHint } from '@/core/commands/slashCommand';
import type { ProviderCommandDropdownConfig } from '@/core/providers/commands/ProviderCommandCatalog';
import type { ProviderCommandDiscoverySource } from '@/core/providers/commands/ProviderCommandDiscoveryStore';
import type { ProviderCommandEntry, ProviderCommandKind } from '@/core/providers/commands/ProviderCommandEntry';
import type { ProviderId } from '@/core/providers/types';
import { t } from '@/i18n/i18n';

import type {
  ComposerDropdownItem,
  ComposerDropdownSource,
  ComposerDropdownValueItem,
  ComposerSelectionAction,
  ComposerTriggerMatch,
} from './types';

type SlashValue = { readonly kind: 'command' | 'retry' };

type SlashCommandDropdownItem = ComposerDropdownValueItem & {
  readonly aliases?: readonly string[];
  readonly name: string;
};

interface RankedCommand {
  readonly item: SlashCommandDropdownItem;
  /** Lower ranks list first: exact name, name prefix, name substring, then description-only. */
  readonly rank: number;
}

function nameRank(name: string, query: string): number {
  const key = name.toLocaleLowerCase();
  if (key === query) return 0;
  if (key.startsWith(query)) return 1;
  return key.includes(query) ? 2 : Number.POSITIVE_INFINITY;
}

/** Maps search-key offsets to enclosing boundaries in the unchanged command name. */
function originalMatchRange(name: string, key: string, start: number, end: number) {
  if (key.length === name.length) return { start, end };
  let originalStart = 0;
  let originalEnd = name.length;
  let boundary = 0;
  for (const character of name) {
    boundary += character.length;
    const foldedBoundary = name.slice(0, boundary).toLocaleLowerCase().length;
    if (foldedBoundary <= start) originalStart = boundary;
    if (foldedBoundary >= end) {
      originalEnd = boundary;
      break;
    }
  }
  return { start: originalStart, end: originalEnd };
}

/** Ranks by the best-matching name and marks it; an alias is shown only when it beats the primary name. */
function rankCommand(item: SlashCommandDropdownItem, query: string): RankedCommand | null {
  const prefix = item.label.slice(0, item.label.length - item.name.length);
  const primary = nameRank(item.name, query);
  const alias = (item.aliases ?? [])
    .map(name => ({ name, rank: nameRank(name, query) }))
    .reduce<{ name: string; rank: number } | null>((best, next) => (!best || next.rank < best.rank ? next : best), null);
  const matchIn = (name: string, offset: number) => {
    if (!query) return undefined;
    const key = name.toLocaleLowerCase();
    const start = key.indexOf(query);
    const range = originalMatchRange(name, key, start, start + query.length);
    return { start: offset + range.start, end: offset + range.end };
  };
  if (alias && alias.rank < primary) {
    return {
      item: { ...item, labelNote: { text: alias.name, match: matchIn(alias.name, 0) } },
      rank: alias.rank,
    };
  }
  if (Number.isFinite(primary)) {
    return { item: { ...item, labelMatch: matchIn(item.name, prefix.length) }, rank: primary };
  }
  return item.detail?.toLocaleLowerCase().includes(query) ? { item, rank: 3 } : null;
}

export interface SlashCommandSourceOptions {
  readonly hiddenCommands?: ReadonlySet<string>;
  readonly includeBuiltIns?: boolean;
  readonly providerConfig?: ProviderCommandDropdownConfig;
  readonly providerDiscovery?: ProviderCommandDiscoverySource<ProviderCommandEntry>;
  readonly providerId?: ProviderId | null;
}

export class SlashCommandSource implements ComposerDropdownSource {
  readonly id = 'slash-commands';

  // The menu can stay open across catalog changes. Built-ins and trigger configuration
  // also work without a provider discovery source.
  private menu:
    | { phase: 'closed' | 'destroyed' }
    | { phase: 'open'; watch: AbortController | null } = { phase: 'closed' };
  private binding: {
    source: ProviderCommandDiscoverySource<ProviderCommandEntry>;
    unsubscribe: () => void;
  } | null = null;
  private hiddenCommands: ReadonlySet<string>;
  private includeBuiltIns: boolean;
  private readonly listeners = new Set<() => void>();
  private providerConfig: ProviderCommandDropdownConfig | null;
  private providerId: ProviderId | null;
  /** Provider command kinds by lowercased inserted token; every change that can alter it notifies, which drops it. */
  #providerCommandKinds: ReadonlyMap<string, ProviderCommandKind> | null = null;

  constructor(options: SlashCommandSourceOptions = {}) {
    this.hiddenCommands = options.hiddenCommands ?? new Set();
    this.includeBuiltIns = options.includeBuiltIns ?? true;
    this.providerConfig = options.providerConfig ?? null;
    this.providerId = options.providerId ?? options.providerConfig?.providerId ?? null;
    this.#bindDiscovery(options.providerDiscovery ?? null);
  }

  onOpen(): void {
    if (this.menu.phase !== 'closed') return;
    this.menu = { phase: 'open', watch: null };
    this.#watchDiscovery();
    if (this.providerConfig?.refreshOnOpen && this.binding?.source.getSnapshot().status !== 'idle') {
      this.#startDiscovery('retry');
    }
  }

  onClose(): void {
    if (this.menu.phase !== 'open') return;
    const { watch } = this.menu;
    this.menu = { phase: 'closed' };
    watch?.abort();
  }

  #watchDiscovery(): void {
    if (this.menu.phase !== 'open') return;
    this.menu.watch?.abort();
    const source = this.binding?.source;
    const watch = source?.watch ? new AbortController() : null;
    this.menu.watch = watch;
    if (watch) source?.watch?.(watch.signal);
  }

  clearProviderCatalog(): void {
    this.providerConfig = null;
    this.#bindDiscovery(null);
    this.notify();
  }

  destroy(): void {
    this.onClose();
    this.menu = { phase: 'destroyed' };
    this.#bindDiscovery(null);
    this.#providerCommandKinds = null;
    this.listeners.clear();
  }

  load(
    match: ComposerTriggerMatch,
    _signal: AbortSignal,
  ): readonly ComposerDropdownItem[] {
    const snapshot = this.binding?.source.getSnapshot();
    let result = snapshot;
    if (snapshot?.status === 'idle') {
      this.#startDiscovery('load');
      result = { status: 'loading' };
    }
    const providerEntries = result?.status === 'ready' ? result.items : [];
    const includeBuiltIns = this.includeBuiltIns
      && match.atInputStart
      && match.trigger === '/';
    const query = match.query.toLocaleLowerCase();
    const items = this.#buildItems(providerEntries, includeBuiltIns)
      .map(item => rankCommand(item, query))
      .filter((ranked): ranked is RankedCommand => ranked !== null)
      .sort((left, right) => left.rank - right.rank || left.item.label.localeCompare(right.item.label))
      .map(ranked => ranked.item);

    if (result && result.status !== 'ready' && result.status !== 'empty') {
      const label = result.status === 'requires-session' || result.status === 'error'
        ? result.message
        : t('chat.suggestions.providerLoading');
      const statusItems: ComposerDropdownItem[] = [
        ...items,
        {
          id: `provider-${result.status}`,
          kind: 'status',
          label,
          state: result.status === 'error' ? 'error' : 'loading',
        },
      ];
      if (result.status === 'error' && result.retryable) {
        statusItems.push({
          detail: t('chat.suggestions.providerRetry'),
          icon: 'refresh-cw',
          id: 'provider-retry',
          kind: 'value',
          label: t('common.retry'),
          replacement: '',
          value: { kind: 'retry' } satisfies SlashValue,
        });
      }
      return statusItems;
    }
    return items;
  }

  match(input: string, cursor: number): ComposerTriggerMatch | null {
    const before = input.slice(0, cursor);
    const triggers = this.providerConfig?.triggerChars ?? ['/'];
    for (let index = cursor - 1; index >= 0; index--) {
      const char = before[index];
      if (/\s/.test(char)) break;
      if (!triggers.includes(char)) continue;
      if (index > 0 && !/\s/.test(before[index - 1])) return null;
      const query = before.slice(index + 1);
      if (/\s/.test(query)) return null;
      return {
        atInputStart: index === 0,
        end: cursor,
        query,
        start: index,
        trigger: char,
      };
    }
    return null;
  }

  select(
    item: ComposerDropdownValueItem,
    _match: ComposerTriggerMatch,
  ): ComposerSelectionAction {
    const value = item.value as SlashValue | undefined;
    if (!value) return { kind: 'none' };
    if (value.kind === 'retry') {
      return {
        kind: 'invoke',
        onApplied: () => this.#startDiscovery('retry'),
      };
    }
    return {
      kind: 'replace',
      text: item.replacement,
    };
  }

  /** Resolves an inserted token such as `/review` with the same precedence the dropdown offers it. */
  resolveCommandKind(token: string, atInputStart: boolean): ProviderCommandKind | null {
    const key = token.toLocaleLowerCase();
    if (this.includeBuiltIns && atInputStart && key.startsWith('/')) {
      const name = key.slice(1);
      if (getBuiltInCommandsForDropdown(this.providerId ?? undefined).some(command =>
        [command.name, ...(command.aliases ?? [])].some(alias => alias.toLocaleLowerCase() === name))) {
        return 'command';
      }
    }
    this.#providerCommandKinds ??= this.#indexProviderCommands();
    return this.#providerCommandKinds.get(key) ?? null;
  }

  #indexProviderCommands(): ReadonlyMap<string, ProviderCommandKind> {
    const kinds = new Map<string, ProviderCommandKind>();
    const snapshot = this.binding?.source.getSnapshot();
    if (snapshot?.status !== 'ready') return kinds;
    for (const item of snapshot.items) {
      if (this.hiddenCommands.has(item.name.toLocaleLowerCase())) continue;
      const key = `${item.insertPrefix}${item.name}`.toLocaleLowerCase();
      // The first matching entry wins.
      if (!kinds.has(key)) kinds.set(key, item.kind);
    }
    return kinds;
  }

  /** Destinations without Claudian built-in commands hide them entirely. */
  setBuiltInsEnabled(enabled: boolean): void {
    if (this.includeBuiltIns === enabled) return;
    this.includeBuiltIns = enabled;
    this.notify();
  }

  setHiddenCommands(commands: ReadonlySet<string>): void {
    this.hiddenCommands = commands;
    this.notify();
  }

  setProviderCatalog(
    config: ProviderCommandDropdownConfig,
    discovery: ProviderCommandDiscoverySource<ProviderCommandEntry>,
  ): void {
    if (this.menu.phase === 'destroyed') return;
    this.providerConfig = config;
    this.providerId = config.providerId;
    this.#bindDiscovery(discovery);
    this.notify();
  }

  setProviderId(providerId: ProviderId | null): void {
    this.providerId = providerId;
    this.notify();
  }

  subscribeInvalidation(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #bindDiscovery(source: ProviderCommandDiscoverySource<ProviderCommandEntry> | null): void {
    this.binding?.unsubscribe();
    this.binding = source ? { source, unsubscribe: source.subscribe(() => this.notify()) } : null;
    this.#watchDiscovery();
  }

  #startDiscovery(action: 'load' | 'retry'): void {
    const binding = this.binding;
    if (!binding) return;
    void Promise.resolve().then(() => {
      if (this.binding === binding) return binding.source[action]();
    }).catch(() => undefined);
  }

  #buildItems(
    providerEntries: readonly ProviderCommandEntry[],
    includeBuiltIns: boolean,
  ): SlashCommandDropdownItem[] {
    const items: SlashCommandDropdownItem[] = [];
    const seen = new Set<string>();

    if (includeBuiltIns) {
      for (const command of getBuiltInCommandsForDropdown(this.providerId ?? undefined)) {
        const key = command.name.toLocaleLowerCase();
        if (seen.has(key)) continue;
        for (const name of [command.name, ...(command.aliases ?? [])]) seen.add(name.toLocaleLowerCase());
        const description = t(command.descriptionKey);
        items.push({
          aliases: command.aliases,
          detail: command.argumentHint
            ? `${description} · ${normalizeArgumentHint(command.argumentHint)}`
            : description,
          id: command.id,
          kind: 'value',
          label: `/${command.name}`,
          name: command.name,
          replacement: `/${command.name} `,
          value: { kind: 'command' } satisfies SlashValue,
        });
      }
    }

    for (const entry of providerEntries) {
      const key = entry.name.toLocaleLowerCase();
      if (seen.has(key) || this.hiddenCommands.has(key)) continue;
      seen.add(key);
      items.push({
        detail: entry.argumentHint
          ? `${entry.description ?? ''} · ${normalizeArgumentHint(entry.argumentHint)}`.trim()
          : entry.description,
        id: entry.id,
        kind: 'value',
        label: `${entry.displayPrefix}${entry.name}`,
        name: entry.name,
        replacement: `${entry.insertPrefix}${entry.name} `,
        value: { kind: 'command' } satisfies SlashValue,
      });
    }
    return items;
  }

  private notify(): void {
    this.#providerCommandKinds = null;
    for (const listener of this.listeners) listener();
  }
}
