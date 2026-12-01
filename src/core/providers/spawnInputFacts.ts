/** Each named input that holds non-blank text, trimmed, in order. */
export function spawnInputFacts(input: Readonly<Record<string, unknown>>, keys: readonly string[]): string[] {
  return keys.flatMap(key => {
    const value = input[key];
    return typeof value === 'string' && value.trim() ? [value.trim()] : [];
  });
}
