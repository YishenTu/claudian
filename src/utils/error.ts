export function toError(value: unknown, fallbackMessage: string): Error {
  if (value instanceof Error) return value;

  const message = typeof value === 'string' && value.length > 0
    ? value
    : fallbackMessage;
  return new Error(message, { cause: value });
}

export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
