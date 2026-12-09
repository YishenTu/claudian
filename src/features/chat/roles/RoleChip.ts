export const DEFAULT_ROLE_ICON = 'sparkles';

/**
 * Coordinates role display synchronization with the bottom-left unified model selector.
 * Kept as a dedicated tab port handle so existing callers (`tab.composer.refreshRole()`) stay decoupled.
 */
export class RoleChip {
  constructor(private readonly onSync?: () => void) {}

  refresh(): void {
    this.onSync?.();
  }

  destroy(): void {}
}
