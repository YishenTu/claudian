import { isSkill } from '@/core/commands/slashCommand';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import { AsyncDisposal } from '@/utils/AsyncDisposal';

import type {
  ProviderCommandCatalog,
  ProviderCommandDropdownConfig,
  ProviderCommandListContext,
} from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderCommandEntry } from '../../../core/providers/commands/ProviderCommandEntry';
import type { SlashCommand } from '../../../core/types';

function slashCommandToEntry(cmd: SlashCommand): ProviderCommandEntry {
  const skill = isSkill(cmd);
  // Claude Code owns every command it reports; only Claudian-authored vault commands are editable.
  const native = cmd.source === 'sdk' || cmd.source === 'builtin';
  return {
    id: cmd.id,
    providerId: 'claude',
    kind: skill ? 'skill' : 'command',
    name: cmd.name,
    description: cmd.description,
    content: cmd.content,
    argumentHint: cmd.argumentHint,
    allowedTools: cmd.allowedTools,
    model: cmd.model,
    disableModelInvocation: cmd.disableModelInvocation,
    userInvocable: cmd.userInvocable,
    context: cmd.context,
    agent: cmd.agent,
    hooks: cmd.hooks,
    scope: cmd.source === 'builtin' ? 'builtin' : native ? 'runtime' : 'vault',
    source: cmd.source ?? 'user',
    displayPrefix: '/',
    insertPrefix: '/',
  };
}

// Built-ins Claudian supports in its chat (it forwards `active_goal` state), so the picker keeps them.
const LISTED_NATIVE_COMMANDS = new Set(['goal']);

// A cold CLI start plus capped MCP startup can exceed the shared picker deadline.
const CLAUDE_COMMAND_DISCOVERY_TIMEOUT_MS = 30_000;

export type CommandProbe = (signal?: AbortSignal) => Promise<SlashCommand[]>;

interface ActiveCommandProbe {
  readonly completion: Promise<void>;
  readonly controller: AbortController;
  resolveCompletion(): void;
}

/** Receives the commands another Claude Code runtime probe reported. */
export type SharedCommandProbeResult = (commands: readonly SlashCommand[]) => void;

/**
 * Commands probed once stay cached until a refresh, environment transition or disposal;
 * failures are not cached. Model discovery shares its probe through `acceptSharedProbe`.
 */
export class ClaudeCommandCatalog implements ProviderCommandCatalog {
  private readonly activeProbes = new Set<ActiveCommandProbe>();
  private readonly disposal = new AsyncDisposal();
  private readonly transitions = new ProviderTransitionFence();
  // A shared probe can fill only the cache that was active when it began.
  private cache: { commands?: SlashCommand[] } = {};

  constructor(private probe?: CommandProbe) {}

  async listDropdownEntries(context: ProviderCommandListContext): Promise<ProviderCommandEntry[]> {
    context.signal?.throwIfAborted();
    // SDK commands already include vault commands/skills (the SDK scans
    // .claude/commands/ and .claude/skills/ internally). No file scan needed.
    const commands = context.commandSnapshot ?? await this.#ensureProbed(context.signal);
    // Claude Code's own commands mostly target its terminal UI, so the picker offers only skills and
    // custom commands, plus the few built-ins Claudian supports. A marked row runs for its name, so it
    // also hides an unmarked row sharing that name.
    // Snapshots from CLIs that do not mark built-ins cannot be classified and are kept whole.
    const nativeNames = new Set(commands
      .filter(cmd => cmd.source === 'builtin')
      .map(cmd => cmd.name.toLowerCase())
      .filter(name => !LISTED_NATIVE_COMMANDS.has(name)));
    return commands
      .filter(cmd => !nativeNames.has(cmd.name.toLowerCase()))
      .map(slashCommandToEntry);
  }

  /** Probe the SDK for commands; each request owns its probe and cancellation. */
  async #ensureProbed(signal?: AbortSignal): Promise<SlashCommand[]> {
    signal?.throwIfAborted();
    if (this.probesBlocked) return [];
    if (this.cache.commands) return this.cache.commands;
    if (!this.probe) return [];
    return await this.#runProbe(signal);
  }

  async #runProbe(signal?: AbortSignal): Promise<SlashCommand[]> {
    let resolveCompletion!: () => void;
    const entry: ActiveCommandProbe = {
      completion: new Promise(resolve => { resolveCompletion = resolve; }),
      controller: new AbortController(),
      resolveCompletion: () => resolveCompletion(),
    };
    const onAbort = (): void => entry.controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    this.activeProbes.add(entry);
    try {
      entry.controller.signal.throwIfAborted();
      const commands = await this.probe?.(entry.controller.signal) ?? [];
      entry.controller.signal.throwIfAborted();
      this.cache.commands = commands.map(command => ({ ...command }));
      return this.cache.commands;
    } catch (error) {
      signal?.throwIfAborted();
      if (entry.controller.signal.aborted) return [];
      // Failures stay uncached so a retry re-probes.
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.activeProbes.delete(entry);
      entry.resolveCompletion();
    }
  }

  /**
   * Called when another probe of the same Claude Code initialization starts. Its commands fill an
   * empty cache only if no refresh, transition or disposal invalidated the cache meanwhile.
   */
  acceptSharedProbe(): SharedCommandProbeResult {
    const cache = this.cache;
    return commands => {
      if (this.probesBlocked || cache !== this.cache || this.cache.commands) return;
      this.cache.commands = commands.map(command => ({ ...command }));
    };
  }

  getDropdownConfig(): ProviderCommandDropdownConfig {
    return {
      providerId: 'claude',
      triggerChars: ['/'],
      discoveryTimeoutMs: CLAUDE_COMMAND_DISCOVERY_TIMEOUT_MS,
    };
  }

  async quiesceForEnvironmentChange(): Promise<void> {
    this.transitions.beginTransition();
    try {
      await this.#drainProbes();
    } finally {
      this.transitions.endTransition();
    }
  }

  async beginEnvironmentTransition(): Promise<void> {
    this.transitions.beginTransition();
    await this.#drainProbes();
  }

  endEnvironmentTransition(): void {
    this.transitions.endTransition();
  }

  async #drainProbes(): Promise<void> {
    this.#invalidateProbeCache();
    await Promise.all([...this.activeProbes].map(entry => entry.completion));
  }

  dispose(): Promise<void> {
    return this.disposal.run(() => {
      this.transitions.dispose();
      return this.#drainProbes();
    });
  }

  #invalidateProbeCache(): void {
    this.cache = {};
    for (const entry of this.activeProbes) {
      entry.controller.abort();
    }
  }

  private get probesBlocked(): boolean {
    return this.transitions.isUnavailable();
  }
}
