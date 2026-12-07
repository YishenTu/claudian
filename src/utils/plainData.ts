export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export function recordOrEmpty(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? {};
}

export function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function nonBlankStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function trimmedStringOrNull(value: unknown): string | null {
  return trimmedString(value) || null;
}

export function trimmedStringOrUndefined(value: unknown): string | undefined {
  return trimmedString(value) || undefined;
}

export function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string');
}

export function firstTrimmedStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = trimmedStringOrUndefined(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Whether two plain data values (primitives, arrays and plain objects, as records and their
 * projections hold) have the same content. Shared references compare equal without being walked,
 * and the walk stops at the first difference.
 */
export function equalPlainData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  return aKeys.every(key => Object.hasOwn(bRecord, key) && equalPlainData(aRecord[key], bRecord[key]));
}

export function equalSerializedJSON(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
