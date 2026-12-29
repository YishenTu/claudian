import { StartupProfiler } from '../performance/StartupProfiler';
import type { ProviderHost } from './ProviderHost';
import { ProviderInitializationBoundary } from './ProviderInitializationBoundary';
import type {
  ProviderId,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from './types';

/**
 * Owns lazy provider workspaces. Active callers await the published services.
 * Passive consumers and callers already inside a transition can inspect readiness
 * without starting work or acquiring the provider lock again.
 */
export class ProviderWorkspaceRegistry {
  private static boundary = new ProviderInitializationBoundary();

  static register(
    providerId: ProviderId,
    registration: ProviderWorkspaceRegistration,
  ): void {
    this.boundary.register(providerId, registration);
  }

  static providesSessionArchive(providerId: ProviderId): boolean {
    return this.boundary.providesSessionArchive(providerId);
  }

  static providesAccountUsage(providerId: ProviderId): boolean {
    return this.boundary.providesAccountUsage(providerId);
  }

  static getAgentSkillProviderIds(): ProviderId[] {
    return this.boundary.getAgentSkillProviderIds();
  }

  static async ensureInitialized(
    plugin: ProviderHost,
    providerId: ProviderId,
  ): Promise<ProviderWorkspaceServices> {
    const span = StartupProfiler.start(`provider-init:${providerId}`);
    try {
      return await this.boundary.ensureInitialized(plugin, providerId);
    } catch (error) {
      StartupProfiler.increment('provider-init-failures');
      throw error;
    } finally {
      StartupProfiler.finish(span);
    }
  }

  static getIfInitialized(
    providerId: ProviderId,
  ): ProviderWorkspaceServices | null {
    return this.boundary.getIfInitialized(providerId);
  }

  static async disposeInitialized(): Promise<void> {
    await this.boundary.disposeInitialized();
  }

  static clear(): void {
    this.boundary = new ProviderInitializationBoundary();
  }

  /** Provider adapters that require their own workspace cannot operate before publication. */
  static requireServices(
    providerId: ProviderId,
  ): ProviderWorkspaceServices {
    const services = this.getIfInitialized(providerId);
    if (!services) {
      throw new Error(`Provider workspace "${providerId}" is not initialized.`);
    }
    return services;
  }
}
