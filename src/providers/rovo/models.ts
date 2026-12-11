import { isRecord, trimmedString } from '@/utils/plainData';

import type { ACPSessionModelState } from '../acp';

export interface RovoModel {
  contextWindow?: number;
  displayName: string;
  rawId: string;
}

export const ROVO_MODEL_PREFIX = 'rovo/';

export function encodeRovoModelId(rawModelId: string): string {
  const normalized = rawModelId.trim();
  if (!normalized || normalized === ROVO_MODEL_PREFIX) return '';
  return normalized.startsWith(ROVO_MODEL_PREFIX)
    ? normalized
    : `${ROVO_MODEL_PREFIX}${normalized}`;
}

export function decodeRovoModelId(model: string): string | null {
  const normalized = model.trim();
  if (!normalized.startsWith(ROVO_MODEL_PREFIX)) return null;
  return normalized.slice(ROVO_MODEL_PREFIX.length).trim() || null;
}

export function isRovoModelSelectionId(model: string): boolean {
  return decodeRovoModelId(model) !== null;
}

export function findRovoModel(
  models: readonly RovoModel[],
  modelId: string,
): RovoModel | null {
  const rawId = decodeRovoModelId(modelId) ?? modelId.trim();
  return rawId ? models.find(model => model.rawId === rawId) ?? null : null;
}

/** Reads Rovo's advertised model list and context window metadata from ACP session state. */
export function readRovoSessionModels(
  sessionModels: ACPSessionModelState | null | undefined,
): { currentModelId: string | null; models: RovoModel[] } {
  if (!sessionModels) return { currentModelId: null, models: [] };
  const currentModelId = trimmedString(sessionModels.currentModelId) || null;
  const models: RovoModel[] = [];
  const seen = new Set<string>();

  for (const entry of sessionModels.availableModels ?? []) {
    const rawId = trimmedString(entry.modelId ?? entry.id);
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    const meta = isRecord(entry._meta) ? entry._meta : null;
    const rawContextWindow = meta?.['atlassian:rovo/contextWindow'];
    const contextWindow = typeof rawContextWindow === 'number'
      && Number.isFinite(rawContextWindow)
      && rawContextWindow > 0
      ? Math.floor(rawContextWindow)
      : undefined;
    models.push({
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      displayName: trimmedString(entry.name) || rawId,
      rawId,
    });
  }

  return { currentModelId, models };
}

export function normalizeRovoModels(value: unknown): RovoModel[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, RovoModel>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const rawId = trimmedString(entry.rawId);
    if (!rawId || byId.has(rawId)) continue;
    const contextWindow = typeof entry.contextWindow === 'number'
      && Number.isFinite(entry.contextWindow)
      && entry.contextWindow > 0
      ? Math.floor(entry.contextWindow)
      : undefined;
    byId.set(rawId, {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      displayName: trimmedString(entry.displayName) || rawId,
      rawId,
    });
  }
  return [...byId.values()];
}
