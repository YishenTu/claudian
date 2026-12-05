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
