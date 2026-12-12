import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { decodeKiroConfig } from '../config';
import type { KiroDiscoveredModel } from '../types';

const execFileAsync = promisify(execFile);

const LIST_MODELS_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 512 * 1024;

export type KiroModelCatalogDiscoveryResult =
  | {
    kind: 'completed';
    defaultModelId: string | null;
    diagnostics?: string;
    models: KiroDiscoveredModel[];
  }
  | {
    kind: 'skipped';
    reason: 'provider-disabled' | 'cli-not-found';
  };

export interface KiroModelDiscoveryServiceLike {
  discoverCatalog(signal?: AbortSignal): Promise<KiroModelCatalogDiscoveryResult>;
}

export interface KiroModelDiscoveryRunner {
  run(cliPath: string, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string>;
}

/**
 * Discovers Kiro CLI's available models by running `kiro-cli chat --list-models --format json`
 * as a one-off subprocess call, per Requirement 10.1. Unlike permission modes and model selection
 * inside a running session (both handled over ACP), this uses a direct CLI invocation because
 * ACP's `session/new` model list is only available once a session exists, and listing models
 * should not require starting one.
 *
 * The exact JSON shape `kiro-cli` emits has not been verified against a real build; the parser
 * below accepts the most likely shapes (an array of model objects/strings, or an object with a
 * `models` array and optional `defaultModelId`) and degrades to "no models discovered" rather than
 * throwing when the output doesn't match, so an unexpected format never breaks the provider.
 */
export class KiroModelDiscoveryService implements KiroModelDiscoveryServiceLike {
  private readonly runner: KiroModelDiscoveryRunner;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly resolveCliPath: () => Promise<string | null>,
    runner?: KiroModelDiscoveryRunner,
  ) {
    this.runner = runner ?? new ExecFileKiroModelDiscoveryRunner();
  }

  async discoverCatalog(signal?: AbortSignal): Promise<KiroModelCatalogDiscoveryResult> {
    if (!decodeKiroConfig(this.host.config, this.host.selection).enabled) {
      return { kind: 'skipped', reason: 'provider-disabled' };
    }
    const cliPath = await this.resolveCliPath();
    if (!cliPath) {
      return { kind: 'skipped', reason: 'cli-not-found' };
    }
    try {
      const stdout = await this.runner.run(cliPath, this.host.workingDirectory ?? process.cwd(), { ...process.env }, signal);
      const parsed = parseKiroModelsOutput(stdout);
      return parsed.models.length > 0
        ? { defaultModelId: parsed.defaultModelId, kind: 'completed', models: parsed.models }
        : {
          defaultModelId: null,
          diagnostics: 'kiro-cli reported no available models.',
          kind: 'completed',
          models: [],
        };
    } catch (error) {
      if (signal?.aborted) {
        return { defaultModelId: null, diagnostics: 'Model discovery was cancelled.', kind: 'completed', models: [] };
      }
      return {
        defaultModelId: null,
        diagnostics: error instanceof Error ? error.message : 'kiro-cli --list-models failed.',
        kind: 'completed',
        models: [],
      };
    }
  }
}

class ExecFileKiroModelDiscoveryRunner implements KiroModelDiscoveryRunner {
  async run(cliPath: string, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
    const { stdout } = await execFileAsync(cliPath, ['chat', '--list-models', '--format', 'json'], {
      cwd,
      env,
      maxBuffer: MAX_STDOUT_BYTES,
      signal,
      timeout: LIST_MODELS_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout;
  }
}

export function parseKiroModelsOutput(output: string): {
  defaultModelId: string | null;
  models: KiroDiscoveredModel[];
} {
  const trimmed = output.trim();
  if (!trimmed) return { defaultModelId: null, models: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { defaultModelId: null, models: [] };
  }

  const rawModels = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.models)
      ? parsed.models
      : [];
  // `kiro-cli chat --list-models --format json` reports `{ models: [...] }` with no separate
  // default-model marker; its own first entry is the "auto" routing model it defaults to.
  const explicitDefaultModelId = isRecord(parsed) && typeof parsed.defaultModelId === 'string'
    ? parsed.defaultModelId
    : null;

  const models = rawModels
    .map(normalizeRawModel)
    .filter((model): model is KiroDiscoveredModel => model !== null);

  return {
    defaultModelId: explicitDefaultModelId ?? models[0]?.id ?? null,
    models,
  };
}

function normalizeRawModel(value: unknown): KiroDiscoveredModel | null {
  if (typeof value === 'string') {
    const id = value.trim();
    return id ? { id, name: id, reasoningEfforts: [], supportsReasoning: false } : null;
  }
  if (!isRecord(value)) return null;
  // Verified against `kiro-cli chat --list-models --format json` (v3.9.0): `model_id`/`model_name`
  // are the real fields; camelCase aliases are kept in case a future build renames them.
  const id = readTrimmedString(value.model_id) || readTrimmedString(value.id)
    || readTrimmedString(value.modelId) || readTrimmedString(value.name);
  if (!id) return null;
  const reasoningEfforts = Array.isArray(value.reasoningEfforts)
    ? value.reasoningEfforts.filter((effort): effort is string => typeof effort === 'string')
    : [];
  return {
    id,
    description: readTrimmedString(value.description) || undefined,
    name: readTrimmedString(value.model_name) || readTrimmedString(value.name) || id,
    reasoningEfforts,
    supportsReasoning: value.supportsReasoning === true || reasoningEfforts.length > 0,
  };
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
