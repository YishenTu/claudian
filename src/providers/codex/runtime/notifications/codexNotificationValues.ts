export function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string') {
      return value;
    }
  }
  return '';
}

export function getItemId(item: { id?: string } | Record<string, unknown>): string | undefined {
  return typeof item.id === 'string' ? item.id : undefined;
}
