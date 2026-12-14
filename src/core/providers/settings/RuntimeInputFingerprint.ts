import { createHash } from 'node:crypto';

import { parseEnvironmentVariables } from '@/core/process/env';

const RUNTIME_INPUT_FINGERPRINT_VERSION = 1;

const FINGERPRINT_PREFIX = `runtime-input:v${RUNTIME_INPUT_FINGERPRINT_VERSION}:`;
const MISSING_VALUE = Object.freeze({ missing: true });

export interface RuntimeInputFingerprintOptions {
  additionalInputs?: Readonly<Record<string, string | undefined>>;
  /** Omit to hash the whole configured environment. An empty list selects no keys. */
  environmentKeys?: readonly string[];
  environmentText: string;
}

export function createRuntimeInputFingerprint(
  options: RuntimeInputFingerprintOptions,
): string {
  const environment = parseEnvironmentVariables(options.environmentText || '');
  const environmentEntries = Array.from(new Set(
    (options.environmentKeys ?? Object.keys(environment)).map(key => key.trim()).filter(Boolean),
  ))
    .sort((left, right) => left.localeCompare(right))
    .map(key => [
      key,
      Object.prototype.hasOwnProperty.call(environment, key)
        ? environment[key]
        : MISSING_VALUE,
    ] as const);
  const additionalEntries = Object.entries(options.additionalInputs ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, value === undefined ? MISSING_VALUE : value] as const);
  const canonicalInput = JSON.stringify({
    additionalInputs: additionalEntries,
    environment: environmentEntries,
    version: RUNTIME_INPUT_FINGERPRINT_VERSION,
  });
  const digest = createHash('sha256').update(canonicalInput, 'utf8').digest('hex');
  return `${FINGERPRINT_PREFIX}${digest}`;
}

/** Fingerprint of the whole configured environment plus launch inputs (CLI path, execution target). */
export function createEnvironmentRuntimeInputFingerprint(
  environmentText: string,
  additionalInputs?: Readonly<Record<string, string | undefined>>,
): string {
  return createRuntimeInputFingerprint({
    additionalInputs,
    environmentText,
  });
}
