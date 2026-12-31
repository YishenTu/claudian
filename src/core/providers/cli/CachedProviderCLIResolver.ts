import { getInstallationKey } from '@/core/device/InstallationKey';
import { findCLIBinaryPath, resolveConfiguredCLIPath } from '@/core/process/cliBinaryLocator';
import { parseEnvironmentVariables } from '@/core/process/env';

import { createRuntimeInputFingerprint } from '../settings/RuntimeInputFingerprint';

export interface ProviderCLISettingsProjection {
  cliPathsByHost?: Readonly<Record<string, string>>;
  environmentText: string;
  resolutionInputs?: Readonly<Record<string, string | undefined>>;
}

export interface ProviderCLIResolutionContext extends ProviderCLISettingsProjection {
  environmentVariables: Readonly<Record<string, string>>;
  hostnamePath: string;
}

type ProviderCLIResolution = (
  context: ProviderCLIResolutionContext,
  resolveDefault: () => string | null,
) => string | null;

export interface CachedProviderCLIResolverOptions {
  binaryName: string;
  findBinaryPath?: (additionalPath?: string) => string | null;
  getSettingsProjection: (settings: Record<string, unknown>) => ProviderCLISettingsProjection;
  hostnameKey?: string;
  providerId: string;
  resolve?: ProviderCLIResolution;
  shouldCache?: (result: string | null, context: ProviderCLIResolutionContext) => boolean;
}

export class CachedProviderCLIResolver {
  private cache: { key: string; resolution: string | null } | null = null;
  private readonly hostnameKey: string;

  constructor(private readonly options: CachedProviderCLIResolverOptions) {
    this.hostnameKey = options.hostnameKey ?? getInstallationKey();
  }

  resolveFromSettings(
    settings: Record<string, unknown>,
    resolutionInputs?: ProviderCLISettingsProjection['resolutionInputs'],
  ): string | null {
    const projection = this.options.getSettingsProjection(settings);
    return this.resolve({
      ...projection,
      resolutionInputs: { ...projection.resolutionInputs, ...resolutionInputs },
    });
  }

  resolve(projection: ProviderCLISettingsProjection): string | null {
    const context = this.#createResolutionContext(projection);
    const cacheKey = this.#createCacheKey(context);
    if (this.cache?.key === cacheKey) {
      return this.cache.resolution;
    }

    const resolveDefault = (): string | null => {
      const runtimePath = resolveEnvironmentPath(context.environmentVariables);
      return resolveConfiguredCLIPath(context.hostnamePath)
        ?? (this.options.findBinaryPath
          ? this.options.findBinaryPath(runtimePath)
          : findCLIBinaryPath(this.options.binaryName, runtimePath));
    };

    const resolution = this.options.resolve
      ? this.options.resolve(context, resolveDefault)
      : resolveDefault();
    this.cache = this.options.shouldCache?.(resolution, context) === false
      ? null
      : { key: cacheKey, resolution };
    return resolution;
  }

  reset(): void {
    this.cache = null;
  }

  #createResolutionContext(
    projection: ProviderCLISettingsProjection,
  ): ProviderCLIResolutionContext {
    const environmentText = projection.environmentText || '';
    return {
      ...projection,
      environmentText,
      environmentVariables: parseEnvironmentVariables(environmentText),
      hostnamePath: (projection.cliPathsByHost?.[this.hostnameKey] ?? '').trim(),
    };
  }

  #createCacheKey(context: ProviderCLIResolutionContext): string {
    const additionalInputs: Record<string, string | undefined> = {
      binaryName: this.options.binaryName,
      environmentText: context.environmentText,
      hostnameCliPath: context.hostnamePath,
      providerId: this.options.providerId,
    };
    for (const [key, value] of Object.entries(context.resolutionInputs ?? {})) {
      additionalInputs[`provider:${key}`] = value;
    }

    return createRuntimeInputFingerprint({
      additionalInputs,
      environmentKeys: Object.keys(context.environmentVariables),
      environmentText: context.environmentText,
    });
  }
}

function resolveEnvironmentPath(
  environmentVariables: Readonly<Record<string, string>>,
): string | undefined {
  if (environmentVariables.PATH !== undefined) {
    return environmentVariables.PATH;
  }
  if (process.platform !== 'win32') {
    return undefined;
  }
  const entries = Object.entries(environmentVariables);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i][0].toLowerCase() === 'path') {
      return entries[i][1];
    }
  }
  return undefined;
}
