/** Render unknown values without implicit object coercion or circular-JSON failures. */
export function stringifyUnknown(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? '[Unserializable value]';
    } catch {
      return '[Unserializable value]';
    }
  }
  return String(value);
}

export function stringifyToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';

  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}
