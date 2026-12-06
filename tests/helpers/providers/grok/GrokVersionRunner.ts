import type { GrokCatalogCommandRequest, GrokCatalogCommandRunner } from '@/providers/grok/runtime/GrokModelDiscoveryService';

export const GROK_UNIFIED_VERSION = 'grok 2.0.13 (c886b8920efa, public 1.0.104) [unified]\n';
export const GROK_LEGACY_VERSION = 'grok 1.0.104 (c886b8920efa)\n';

/**
 * The Grok CLI answering `--version` as captured; null answers as a CLI that cannot run. Setting `stdout`
 * replaces the CLI in place, as an update does.
 */
export function createGrokVersionRunner(stdout: string | null): GrokCatalogCommandRunner & {
  requests: GrokCatalogCommandRequest[];
  stdout: string | null;
} {
  const runner = {
    requests: [] as GrokCatalogCommandRequest[],
    stdout,
    run: async (request: GrokCatalogCommandRequest) => {
      if (request.args.at(-1) !== '--version') throw new Error(`Unexpected Grok command: ${request.args.join(' ')}`);
      runner.requests.push(request);
      return runner.stdout === null
        ? { exitCode: null, stdout: '', termination: 'error' as const }
        : { exitCode: 0, stdout: runner.stdout };
    },
  };
  return runner;
}
