import { Menu } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { RoleReader, RoleRecord } from '@/core/types';
import type { ComposerInfoRow } from '@/features/chat/composer/ComposerInfoRow';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import { projectColorClasses } from '@/features/chat/projects/projectColor';
import { t } from '@/i18n/i18n';

export const DEFAULT_ROLE_ICON = 'sparkles';

export interface RoleChipDeps {
  roles: Pick<RoleReader, 'get' | 'list'>;
  conversation: Pick<ConversationController, 'role'>;
  getProviderId: () => ProviderId | null;
  isEnabled?: () => boolean;
  onSelectRole: (role: RoleRecord | null) => Promise<void> | void;
  onEditRole?: (role: RoleRecord) => void;
  onCreateRole?: () => void;
  onImportPresets?: () => void | Promise<unknown>;
}

/**
 * The role in the composer info row, beside the project and Linked content chips.
 * Shows the active role or a subtle `+ Role` assignment entry when none is active.
 */
export class RoleChip {
  constructor(
    private readonly infoRow: ComposerInfoRow,
    private readonly deps: RoleChipDeps,
  ) {}

  refresh(): void {
    if (this.deps.isEnabled && !this.deps.isEnabled()) {
      this.infoRow.setRole(null);
      return;
    }
    const { roleId, changeable } = this.deps.conversation.role;
    const role = this.deps.roles.get(roleId);
    if (!role || role.isArchived) {
      this.infoRow.setRole({
        label: t('chat.roles.assignChip'),
        icon: DEFAULT_ROLE_ICON,
        ariaLabel: t('chat.roles.assignChipLabel'),
        hasPopup: 'menu',
        disabled: !changeable,
        subtle: true,
        onActivate: anchorEl => this.showMenu(anchorEl, null),
      });
      return;
    }
    const iconClassName = projectColorClasses(role.color).join(' ');
    this.infoRow.setRole({
      label: role.name,
      icon: role.icon ?? DEFAULT_ROLE_ICON,
      ...(iconClassName ? { iconClassName } : {}),
      ariaLabel: t('chat.roles.chipLabel', { name: role.name }),
      hasPopup: 'menu',
      disabled: !changeable,
      onActivate: anchorEl => this.showMenu(anchorEl, role),
    });
  }

  destroy(): void {
    this.infoRow.setRole(null);
  }

  private showMenu(anchorEl: HTMLElement, currentRole: RoleRecord | null): void {
    const candidates = this.deps.roles.list().filter(role => !role.isArchived);
    const menu = new Menu().setUseNativeMenu(false);
    let hasPreviousSection = false;
    if (candidates.length > 0) {
      hasPreviousSection = true;
      for (const role of candidates) {
        menu.addItem((item) => {
          item.setTitle(role.name);
          if (currentRole && role.id === currentRole.id) item.setChecked(true);
          item.onClick(() => { void this.deps.onSelectRole(role); });
        });
      }
    } else if (this.deps.onImportPresets) {
      hasPreviousSection = true;
      menu.addItem((item) => {
        item.setTitle(t('chat.roles.importPresets'));
        item.onClick(() => { void this.deps.onImportPresets?.(); });
      });
    }
    if ((currentRole && this.deps.onEditRole) || this.deps.onCreateRole) {
      if (hasPreviousSection) menu.addSeparator();
      hasPreviousSection = true;
      if (currentRole && this.deps.onEditRole) {
        menu.addItem((item) => {
          item.setTitle(t('chat.roles.menu.edit'));
          item.onClick(() => this.deps.onEditRole?.(currentRole));
        });
      }
      if (this.deps.onCreateRole) {
        menu.addItem((item) => {
          item.setTitle(t('chat.roles.newRole'));
          item.onClick(() => this.deps.onCreateRole?.());
        });
      }
    }
    if (currentRole) {
      if (hasPreviousSection) menu.addSeparator();
      menu.addItem((item) => {
        item.setTitle(t('chat.roles.noRole'));
        item.onClick(() => { void this.deps.onSelectRole(null); });
      });
    }
    const rect = anchorEl.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchorEl.ownerDocument);
  }
}
