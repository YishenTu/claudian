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

/** Run a synchronous update without preventing the next recipient from receiving it. */
export function tryPublish(errors: unknown[], refresh: () => void): void {
  try { refresh(); } catch (error) { errors.push(error); }
}

export async function settleFailures(promises: Promise<void>[]): Promise<unknown[]> {
  const results = await Promise.allSettled(promises);
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') {
      const reason: unknown = result.reason;
      failures.push(reason);
    }
  }
  return failures;
}
