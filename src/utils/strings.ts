export function sliceAtCodeUnitLimit(value: string, limit: number): string {
  const cut = value.slice(0, limit);
  if (
    /[\uD800-\uDBFF]$/.test(cut)
    && /^[\uDC00-\uDFFF]/.test(value.slice(limit))
  ) {
    return cut.slice(0, -1);
  }
  return cut;
}

export function stripSurroundingQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}
