import type {
  Options,
  Query,
  query as claudeAgentQuery,
  SDKControlGetUsageResponse,
  SDKControlInitializeResponse,
} from '@anthropic-ai/claude-agent-sdk';

import { getEnhancedPath, parseEnvironmentVariables } from '@/core/process/env';
import { resolveExecutionTarget, resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { createExecutionPathMapper, projectExecutionWorkspace } from '@/core/process/execution-target/WSLPathMapper';

import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { throwIfAborted, toAbortError } from '../../../utils/abort';
import { decodeClaudeConfig, resolveClaudeSettingSources } from '../config';
import { loadClaudeAgentQuery } from '../loadClaudeAgentSDK';
import { createCustomSpawnFunction } from './customSpawn';

const PROBE_CANCELLED = 'Claude Code runtime discovery cancelled';
const PROBE_TIMEOUT_MS = 30_000;
// Session init waits on MCP server startup; cap it so one slow server cannot stall discovery.
const PROBE_MCP_TIMEOUT_MS = '5000';

export type ClaudeLaunchOptions = Required<Pick<
  Options,
  'cwd' | 'pathToClaudeCodeExecutable' | 'env' | 'settingSources' | 'spawnClaudeCodeProcess'
>>;

export interface ClaudeLaunchOptionOverrides {
  readonly executionTarget?: ExecutionTarget;
  /** Environment defaults that the process environment and configured variables override. */
  readonly envDefaults?: Record<string, string>;
}

export async function resolveClaudeExecutionWorkspace(
  host: Pick<ProviderRuntimeHost, 'config'>,
  hostWorkingDirectory: string,
) {
  const target = await resolveExecutionTargetAsync({ settings: decodeClaudeConfig(host.config), hostVaultPath: hostWorkingDirectory });
  return projectExecutionWorkspace(target, hostWorkingDirectory, 'Claude Code cannot map the workspace to its execution target');
}

/** Launch inputs every Claude Code process shares: working folder, executable, environment and settings sources. */
export function buildClaudeLaunchOptions(
  host: Pick<ProviderRuntimeHost, 'config' | 'environmentText'>,
  cwd: string,
  cliPath: string,
  overrides: ClaudeLaunchOptionOverrides = {},
): ClaudeLaunchOptions {
  const customEnv = parseEnvironmentVariables(host.environmentText);
  const config = decodeClaudeConfig(host.config);
  const target = overrides.executionTarget ?? resolveExecutionTarget({ settings: config, hostVaultPath: cwd });
  const enhancedPath = target.method === 'wsl' ? (customEnv.PATH ?? '') : getEnhancedPath(customEnv.PATH, cliPath);
  const targetCwd = target.method === 'wsl' ? createExecutionPathMapper(target).toTargetPath(cwd) : cwd;
  if (!targetCwd) throw new Error('Claude Code cannot map the workspace to its execution target');
  const { loadUserSettings } = config;
  return {
    cwd: targetCwd,
    pathToClaudeCodeExecutable: cliPath,
    env: { ...overrides.envDefaults, ...process.env, ...customEnv, ...(target.method === 'wsl' ? {} : { PATH: enhancedPath }) },
    settingSources: resolveClaudeSettingSources(loadUserSettings),
    spawnClaudeCodeProcess: createCustomSpawnFunction(enhancedPath, { target, hostCwd: cwd, environmentText: host.environmentText }),
  };
}

/** Initialization answer plus the skill names that session init reports separately from commands. */
export type ClaudeRuntimeInitialization = SDKControlInitializeResponse & { readonly skills: readonly string[] };

/** No Claude Code process can start: there is no local vault or no resolvable CLI. */
export class ClaudeRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeRuntimeUnavailableError';
  }
}

type ClaudeProbeOptions = Pick<Options, 'extraArgs' | 'strictMcpConfig'>;

/** Runs `read` against an independent Claude Code process that saves no session, then ends the process. */
async function runClaudeProbe<T>(
  host: ProviderRuntimeHost,
  signal: AbortSignal | undefined,
  createLaunch: (config: ReturnType<typeof decodeClaudeConfig>) => { prompt: Parameters<typeof claudeAgentQuery>[0]['prompt']; options: ClaudeProbeOptions },
  read: (conversation: Query) => Promise<T>,
): Promise<T> {
  throwIfAborted(signal, PROBE_CANCELLED);
  const controller = new AbortController();
  const cancel = (): void => controller.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const timeout = window.setTimeout(
    () => controller.abort(new Error('Claude Code runtime discovery timed out')),
    PROBE_TIMEOUT_MS,
  );
  let conversation: Query | undefined;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(toAbortError(controller.signal, PROBE_CANCELLED));
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  const run = async (): Promise<T> => {
    const cwd = host.workingDirectory;
    if (!cwd) throw new ClaudeRuntimeUnavailableError('Claude Code discovery requires a local vault');
    const target = await resolveExecutionTargetAsync({ settings: decodeClaudeConfig(host.config), hostVaultPath: cwd });
    const cliPath = await host.resolveCliPath({ executionTarget: target });
    throwIfAborted(controller.signal, PROBE_CANCELLED);
    if (!cliPath) throw new ClaudeRuntimeUnavailableError('Claude Code installation not found');
    const agentQuery = await loadClaudeAgentQuery();
    throwIfAborted(controller.signal, PROBE_CANCELLED);
    const { prompt, options } = createLaunch(decodeClaudeConfig(host.config));
    conversation = agentQuery({
      prompt,
      options: {
        ...buildClaudeLaunchOptions(host, cwd, cliPath, { envDefaults: { MCP_TIMEOUT: PROBE_MCP_TIMEOUT_MS }, executionTarget: target }),
        ...options,
        abortController: controller,
        persistSession: false,
      },
    });
    return read(conversation);
  };
  try {
    return await Promise.race([run(), aborted]);
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    controller.signal.removeEventListener('abort', onAbort);
    controller.abort();
    conversation?.close();
  }
}

/**
 * Starts an independent Claude Code process and returns its initialization answer
 * (commands, models, agents, account). An empty prompt makes Claude Code emit
 * session init from local configuration without an inference call.
 */
export function probeClaudeRuntime(
  host: ProviderRuntimeHost,
  signal?: AbortSignal,
): Promise<ClaudeRuntimeInitialization> {
  return runClaudeProbe(host, signal, config => ({
    prompt: '',
    // Match chat launches, which always enable auto mode.
    options: { extraArgs: { 'enable-auto-mode': null, ...(config.enableChrome ? { chrome: null } : {}) } },
  }), async conversation => {
    // Claude Code answers initialize while MCP servers may still be connecting, then pushes
    // `commands_changed` as their prompts arrive. Session init follows MCP startup, and
    // supportedCommands() tracks the latest push, so read commands only after init.
    let skills: readonly string[];
    for (;;) {
      const next = await conversation.next();
      if (next.done) throw new Error('Claude Code runtime discovery ended before initialization');
      if (next.value.type === 'system' && next.value.subtype === 'init') {
        skills = next.value.skills ?? [];
        break;
      }
    }
    const [initialization, commands] = await Promise.all([
      conversation.initializationResult(),
      conversation.supportedCommands(),
    ]);
    return { ...initialization, commands, skills };
  });
}

/** Keeps the process's input open until the probe closes it, so it answers control requests without a prompt. */
const NO_PROMPT: AsyncIterable<never> = {
  [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }),
};

/** Reads the signed-in account's plan usage. No prompt is sent and the user's MCP servers stay off. */
export function probeClaudeUsage(host: ProviderRuntimeHost, signal?: AbortSignal): Promise<SDKControlGetUsageResponse> {
  return runClaudeProbe(host, signal, () => ({ prompt: NO_PROMPT, options: { strictMcpConfig: true } }), conversation => (
    // The local transcript scan behind `behaviors` can take seconds, and nothing shows it.
    conversation.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
  ));
}
