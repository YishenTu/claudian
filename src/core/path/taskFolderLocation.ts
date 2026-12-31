import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';

export const DEFAULT_TASK_FOLDER_LOCATION = 'Claudian/Tasks';

/** Empty selects the default parent. Obsidian cannot index tasks under hidden folders. */
export function normalizeTaskFolderLocation(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return '';
  const path = normalizeLinkedContentPath(trimmed);
  if (!path || /[*"<>:|?]/.test(path)) return null;
  return path.split('/').some(part => part.startsWith('.') || part.endsWith('.')) ? null : path;
}
