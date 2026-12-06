import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { resolveGrokExecutionContext } from './GrokExecutionContext';
import { type GrokCatalogCommandRunner, SpawnGrokCatalogCommandRunner } from './GrokModelDiscoveryService';

/** Grok 1.x, or Grok Build unified (2.x), whose `--version` ends in `[unified]`. */
export type GrokCLIBuild = 'legacy' | 'unified';

const VERSION_TIMEOUT_MS = 5_000;
/** A CLI updated in place keeps its path, so an answer is reused only this long. */
const ANSWER_TTL_MS = 30_000;

/** The `grok <version>` line, wherever a notice puts it; null without one. */
export function parseGrokCLIBuild(versionOutput: string): GrokCLIBuild | null {
  const line = versionOutput.split(/\r?\n/u).map(item => item.trim()).find(item => /^grok \d/u.test(item));
  if (!line) return null;
  return /\[unified\]$/u.test(line) ? 'unified' : 'legacy';
}

/**
 * Which build the configured Grok CLI is, from its `--version`: it decides how Claudian reads history, rewinds and
 * forks. A version that cannot be read is no answer, never 1.x, and is not remembered.
 */
interface GrokCLIBuildAnswer {
  readonly at: number;
  readonly build: GrokCLIBuild;
  readonly key: string;
}

export class GrokCLIBuildDetector {
  #answer: GrokCLIBuildAnswer | null = null;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly runner: GrokCatalogCommandRunner = new SpawnGrokCatalogCommandRunner(),
  ) {}

  /** The build last detected, which chat offers rewinds by before any check; null before one. */
  get lastKnown(): GrokCLIBuild | null {
    return this.#answer?.build ?? null;
  }

  /** `fresh` checks again even after a recent answer, as a starting Grok process does. */
  async detect(options: { readonly fresh?: boolean } = {}): Promise<GrokCLIBuild | null> {
    let answer: GrokCLIBuildAnswer | null = null;
    try {
      const launch = buildTargetLaunchSpec({ ...await resolveGrokExecutionContext(this.host), args: ['--version'] });
      const key = JSON.stringify([launch.command, launch.args, launch.env, launch.targetCwd]);
      const previous = this.#answer;
      if (!options.fresh && previous?.key === key && Date.now() - previous.at < ANSWER_TTL_MS) return previous.build;
      const result = await this.runner.run({ ...launch, cwd: launch.spawnCwd, timeoutMs: VERSION_TIMEOUT_MS });
      const build = result.exitCode === 0 && !result.termination ? parseGrokCLIBuild(result.stdout) : null;
      if (build) answer = { at: Date.now(), build, key };
    } catch {
      // No answer.
    }
    // A check without an answer forgets the last one: the CLI may have been replaced in place.
    this.#answer = answer;
    return answer?.build ?? null;
  }

  /** Forgets the answer when the environment changes. */
  reset(): void {
    this.#answer = null;
  }
}
