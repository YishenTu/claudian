import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { getInstallationKey } from '@/core/device/InstallationKey';

import type { ProviderCLIResolutionContext, ProviderCLIResolver } from '../../../core/providers/types';
import { getKiroProviderSettings } from '../settings';

const execFileAsync = promisify(execFile);

/**
 * Resolves the path to kiro-cli executable.
 * Supports auto-detection from PATH and common installation locations.
 */
export class KiroCLIResolver implements ProviderCLIResolver {
  private cachedPath: string | null = null;
  private validatedPaths = new Map<string, boolean>();

  async resolveFromSettings(
    settings: Record<string, unknown>,
    _context?: ProviderCLIResolutionContext,
  ): Promise<string | null> {
    // Check for user-configured custom path first
    const kiroSettings = getKiroProviderSettings(settings);
    const customPath = kiroSettings.cliPath || kiroSettings.cliPathsByHost[getInstallationKey()];

    if (customPath) {
      if (await this.validateCliPath(customPath)) {
        return customPath;
      }
      // Custom path is invalid, fall through to auto-detection
    }

    // Use cached path if still valid
    if (this.cachedPath && await this.validateCliPath(this.cachedPath)) {
      return this.cachedPath;
    }

    // Auto-detect from PATH and common locations
    const detectedPath = await this.detectCLI();
    if (detectedPath) {
      this.cachedPath = detectedPath;
      return detectedPath;
    }

    return null;
  }

  /**
   * Reset cached state (called when settings change).
   */
  reset(): void {
    this.cachedPath = null;
    this.validatedPaths.clear();
  }

  /**
   * Detect kiro-cli from PATH and common installation locations.
   */
  private async detectCLI(): Promise<string | null> {
    const candidates = this.getCLICandidates();

    for (const candidate of candidates) {
      if (await this.validateCliPath(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  /**
   * Get list of candidate paths to check for kiro-cli.
   */
  private getCLICandidates(): string[] {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const candidates: string[] = [
      'kiro-cli', // Will be found via PATH
    ];

    if (process.platform === 'darwin' || process.platform === 'linux') {
      candidates.push(
        `${home}/.local/bin/kiro-cli`,
        '/usr/local/bin/kiro-cli',
        '/opt/homebrew/bin/kiro-cli',
        `${home}/.kiro/bin/kiro-cli`,
      );
    }

    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || '';
      const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
      candidates.push(
        `${localAppData}\\Kiro\\kiro-cli.exe`,
        `${programFiles}\\Kiro\\kiro-cli.exe`,
        `${home}\\.kiro\\bin\\kiro-cli.exe`,
      );
    }

    return candidates;
  }

  /**
   * Validate that a path points to a working kiro-cli executable.
   */
  private async validateCliPath(path: string): Promise<boolean> {
    // Check cache first
    const cached = this.validatedPaths.get(path);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const { stdout } = await execFileAsync(path, ['--version'], {
        timeout: 10000,
        windowsHide: true,
      });

      // Check if output looks like kiro-cli version output
      const isValid = stdout.toLowerCase().includes('kiro')
        || /^\d+\.\d+\.\d+/.test(stdout.trim());

      this.validatedPaths.set(path, isValid);
      return isValid;
    } catch {
      this.validatedPaths.set(path, false);
      return false;
    }
  }
}

// Singleton instance for the workspace
let cliResolverInstance: KiroCLIResolver | null = null;

export function getKiroCLIResolver(): KiroCLIResolver {
  if (!cliResolverInstance) {
    cliResolverInstance = new KiroCLIResolver();
  }
  return cliResolverInstance;
}

export function resetKiroCLIResolver(): void {
  if (cliResolverInstance) {
    cliResolverInstance.reset();
  }
  cliResolverInstance = null;
}
