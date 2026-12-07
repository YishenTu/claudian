import { finiteNumberOrNull, recordOrEmpty } from '@/utils/plainData';

import type { UsageInfo } from '../../../core/types';

export function buildPiUsageInfo(
  response: unknown,
  model: string | null,
  catalogContextWindow?: number,
  /** Used only while Pi reports no context tokens, as it does right after compaction. */
  estimatedContextTokens?: number,
): UsageInfo | null {
  const stats = recordOrEmpty(response);
  const contextUsage = recordOrEmpty(stats.contextUsage ?? stats.context_usage ?? stats);
  const providerContextWindow = getPositiveNumber(contextUsage.contextWindow)
    ?? getPositiveNumber(contextUsage.context_window)
    ?? getPositiveNumber(contextUsage.window);
  const contextWindow = providerContextWindow ?? getPositiveNumber(catalogContextWindow) ?? 0;
  const contextTokens = finiteNumberOrNull(contextUsage.contextTokens)
    ?? finiteNumberOrNull(contextUsage.context_tokens)
    ?? finiteNumberOrNull(contextUsage.tokens)
    ?? finiteNumberOrNull(contextUsage.used)
    ?? estimatedContextTokens
    ?? 0;
  const inputTokens = finiteNumberOrNull(contextUsage.inputTokens)
    ?? finiteNumberOrNull(contextUsage.input_tokens)
    ?? contextTokens;

  if (contextTokens === 0 && inputTokens === 0) {
    return null;
  }

  return {
    cacheCreationInputTokens: finiteNumberOrNull(contextUsage.cacheCreationInputTokens)
      ?? finiteNumberOrNull(contextUsage.cache_creation_input_tokens)
      ?? 0,
    cacheReadInputTokens: finiteNumberOrNull(contextUsage.cacheReadInputTokens)
      ?? finiteNumberOrNull(contextUsage.cache_read_input_tokens)
      ?? 0,
    contextTokens,
    contextWindow,
    inputTokens,
    ...(model ? { model } : {}),
    percentage: normalizePiUsagePercentage(
      finiteNumberOrNull(contextUsage.percentage),
      contextTokens,
      contextWindow,
    ),
  };
}

function normalizePiUsagePercentage(
  providerPercentage: number | null,
  contextTokens: number,
  contextWindow: number,
): number {
  const rawPercentage = providerPercentage
    ?? (contextWindow > 0 ? (contextTokens / contextWindow) * 100 : 0);
  const wholePercentage = providerPercentage !== null && rawPercentage >= 0 && rawPercentage <= 1
    ? rawPercentage * 100
    : rawPercentage;

  return Math.min(100, Math.max(0, Math.round(wholePercentage)));
}

function getPositiveNumber(value: unknown): number | null {
  const number = finiteNumberOrNull(value);
  return number !== null && number > 0 ? number : null;
}
