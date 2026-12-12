import type { ProviderUIOption } from '../../core/providers/types';

/**
 * Type definitions for Kiro provider.
 */

export const KIRO_PROVIDER_ID = 'kiro' as const;
export type KiroProviderId = typeof KIRO_PROVIDER_ID;

/** Kiro CLI discovered model from --list-models */
export interface KiroDiscoveredModel {
  id: string;
  name: string;
  description?: string;
  supportsReasoning: boolean;
  reasoningEfforts: string[];
}

/** Cached model catalog snapshot */
export interface KiroCatalogSnapshot {
  models: KiroDiscoveredModel[];
  defaultModelId: string | null;
  fingerprint: string;
  refreshedAt: number;
}

/** Default effort levels supported by Kiro CLI */
export const KIRO_EFFORT_LEVELS: readonly ProviderUIOption[] = Object.freeze([
  { value: 'low', label: 'Low', description: 'Quick responses' },
  { value: 'medium', label: 'Medium', description: 'Balanced' },
  { value: 'high', label: 'High', description: 'More thorough' },
  { value: 'xhigh', label: 'Extra High', description: 'Very thorough' },
  { value: 'max', label: 'Maximum', description: 'Most thorough' },
] as const);

/** Fallback shown only until `kiro-cli chat --list-models` succeeds; avoids hardcoding model
 * identifiers that kiro-cli renames or retires frequently. */
export const KIRO_DEFAULT_MODELS: readonly ProviderUIOption[] = Object.freeze([
  { value: 'auto', label: 'Auto', description: 'Kiro CLI picks a model per task' },
] as const);
