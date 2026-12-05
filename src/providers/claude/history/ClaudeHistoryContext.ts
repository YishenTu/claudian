import { getDefaultWSLDistroDependency, resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { probeTargetEnvironment } from '@/core/process/execution-target/TargetEnvironmentProbe';

import { decodeClaudeConfig } from '../config';
import type { ClaudeConfigDirContext } from '../config/ClaudeConfigDir';
import { getClaudeWSLForwardedEnvironment } from '../runtime/claudeWSLEnvironment';

// Only the latest store is retained, keyed by `storeKey`: resolving while its probe runs (reads with the same key
// join it), then resolved. A failed resolution is never retained. It lasts until other inputs resolve, Claude
// runtime inputs change (the reconciler invalidates it), WSL machine facts are re-read for a target on the
// machine's default distro, or reload. Edits to HOME/CLAUDE_CONFIG_DIR/TMPDIR inside the distro's shell startup
// files are seen only then.
// Synchronous metadata projections must never probe WSL.
let store:
  // Resolves to null when the target is not WSL: each caller then keeps its own context and nothing is retained.
  | { readonly phase: 'resolving'; readonly key: string; readonly resolution: Promise<ClaudeConfigDirContext | null> }
  | { readonly phase: 'resolved'; readonly key: string; readonly context: ClaudeConfigDirContext }
  | undefined;
/**
 * Part of every store key, so an invalidation also retires resolutions still in flight: they publish under the
 * key they started with, which no later read matches or joins.
 */
let storeEpoch = 0;

export function invalidateClaudeHistoryContext(): void {
  storeEpoch += 1;
  store = undefined;
}

function storeKey(context: ClaudeConfigDirContext, vaultPath: string): string {
  const settings = decodeClaudeConfig(context.config ?? {});
  return JSON.stringify([
    storeEpoch, vaultPath, context.hostPlatform ?? process.platform,
    context.executionTarget ?? [
      settings.installationMethod, settings.wslDistroOverride, getDefaultWSLDistroDependency(settings, vaultPath),
    ],
    context.environmentText ?? '',
    Object.entries(context.environment ?? process.env).sort(([left], [right]) => left.localeCompare(right)),
  ]);
}

/** Null means WSL has not yet resolved these store inputs; retain native-backed metadata. */
export function getClaudeHistoryContextForProjection(
  context: ClaudeConfigDirContext | undefined,
  vaultPath: string,
): ClaudeConfigDirContext | undefined | null {
  if (!context || context.targetEnvironmentResolved) return context;
  const settings = decodeClaudeConfig(context.config ?? {});
  const isWSL = context.executionTarget?.method === 'wsl'
    || (!context.executionTarget && (context.hostPlatform ?? process.platform) === 'win32' && settings.installationMethod === 'wsl');
  if (!isWSL) return context;
  const current = store;
  if (current?.key === storeKey(context, vaultPath)) return current.phase === 'resolved' ? current.context : null;
  store = undefined;
  return null;
}

/** Resolve Claude's store through the same target shell/environment as the SDK process. */
export async function resolveClaudeHistoryContext(
  context: ClaudeConfigDirContext | undefined,
  vaultPath: string,
): Promise<ClaudeConfigDirContext | undefined> {
  if (!context || context.targetEnvironmentResolved) return context;
  const key = storeKey(context, vaultPath);
  const current = store;
  if (current?.key === key) {
    return current.phase === 'resolved' ? current.context : await current.resolution ?? context;
  }
  const resolving = { phase: 'resolving', key, resolution: resolveStore(context, vaultPath) } as const;
  store = resolving;
  try {
    const resolved = await resolving.resolution;
    // A probe an invalidation or other inputs displaced answers only its own callers.
    if (store === resolving) store = resolved ? { phase: 'resolved', key, context: resolved } : undefined;
    return resolved ?? context;
  } catch (error) {
    if (store === resolving) store = undefined;
    throw error;
  }
}

async function resolveStore(context: ClaudeConfigDirContext, vaultPath: string): Promise<ClaudeConfigDirContext | null> {
  const target = context.executionTarget ?? (context.config ? await resolveExecutionTargetAsync({
    settings: decodeClaudeConfig(context.config ?? {}), hostPlatform: context.hostPlatform, hostVaultPath: vaultPath,
  }) : undefined);
  if (target?.method !== 'wsl') return null;
  const env = Object.fromEntries(Object.entries(context.environment ?? process.env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  const environment = await probeTargetEnvironment({
    target, hostCwd: vaultPath, env, variables: ['HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR'],
    forwardEnvironment: getClaudeWSLForwardedEnvironment(env, context.environmentText ?? ''),
  });
  const home = environment?.HOME;
  const tmpDir = environment?.TMPDIR || '/tmp';
  if (!home?.startsWith('/') || !tmpDir.startsWith('/')) {
    throw new Error('Unable to resolve Claude Code configuration in the selected WSL distro');
  }
  const configDir = environment?.CLAUDE_CONFIG_DIR ?? `${home}/.claude`;
  return {
    ...context, vaultPath, executionTarget: target, targetEnvironmentResolved: true,
    environment: { ...context.environment, HOME: home, CLAUDE_CONFIG_DIR: configDir, TMPDIR: tmpDir },
  };
}
