import type { GrokHistoryWorkspace } from '@/providers/grok/history/GrokConversationHistoryService';
import type { GrokCLIBuildDetector } from '@/providers/grok/runtime/GrokCLIBuildDetector';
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

/** The check of a configured CLI found to be Grok 1.x, for suites about 1.x behavior. */
export function legacyGrokCLIBuild(): Pick<GrokCLIBuildDetector, 'detect' | 'lastKnown'> {
  return { detect: async () => 'legacy', lastKnown: 'legacy' };
}

/** A Grok workspace whose CLI is 1.x, which reads history from its saved files. */
export function legacyGrokHistoryWorkspace(): GrokHistoryWorkspace {
  return {
    cliBuild: legacyGrokCLIBuild(),
    replayReader: { read: async () => { throw new Error('Grok 1.x history is read from its saved files.'); } },
  };
}
