import type { ModelInfo, SDKControlInitializeResponse } from '@anthropic-ai/claude-agent-sdk';

import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { SharedCommandProbeResult } from '../commands/ClaudeCommandCatalog';
import { mapSDKCommands } from '../commands/probeRuntimeCommands';
import { decodeOutputStyles } from '../config';
import type { ClaudeDiscoveredModel } from '../models';
import { isEffortLevel } from '../types/models';
import { probeClaudeRuntime } from './probeClaudeRuntime';

/** Maps one Claude Code model report onto the persisted catalog row. */
export function toClaudeDiscoveredModel(model: ModelInfo): ClaudeDiscoveredModel {
  return {
    value: model.value,
    label: model.displayName || model.value,
    description: model.description,
    ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
    // Older CLIs may report levels this build does not know; they cannot be requested.
    supportedEffortLevels: [...new Set((model.supportedEffortLevels ?? []).filter(isEffortLevel))],
    reasoningMetadataResolved: true,
  };
}

/** What one Claude Code initialization reports for settings: model choices and output style names. */
export interface ClaudeRuntimeCatalog {
  readonly models: ClaudeDiscoveredModel[];
  readonly outputStyles: string[];
}

/** Maps Claude Code's initialization answer onto the persisted catalog. */
export function toClaudeRuntimeCatalog(
  initialization: Pick<SDKControlInitializeResponse, 'models' | 'available_output_styles'>,
): ClaudeRuntimeCatalog {
  return {
    models: initialization.models.map(toClaudeDiscoveredModel),
    outputStyles: decodeOutputStyles(initialization.available_output_styles),
  };
}

/**
 * Claude Code's reported catalog, read from an independent SDK initialization. The same answer
 * lists commands and skills; `onCommands` receives them so command discovery needs no second launch.
 */
export async function probeClaudeCatalog(
  host: ProviderRuntimeHost,
  signal?: AbortSignal,
  onCommands?: SharedCommandProbeResult,
): Promise<ClaudeRuntimeCatalog> {
  const initialization = await probeClaudeRuntime(host, signal);
  onCommands?.(mapSDKCommands(initialization.commands, initialization.skills));
  return toClaudeRuntimeCatalog(initialization);
}
