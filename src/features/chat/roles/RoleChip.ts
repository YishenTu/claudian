import { Menu } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { RoleReader, RoleRecord } from '@/core/types';
import type { ComposerInfoRow } from '@/features/chat/composer/ComposerInfoRow';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import { t } from '@/i18n/i18n';

export const DEFAULT_ROLE_ICON = 'sparkles';

export interface RoleChipDeps {
  roles: Pick<RoleReader, 'get' | 'list'>;
  conversation: Pick<ConversationController, 'role'>;
  getProviderId: () => ProviderId | null;
  onSelectRole: (role: RoleRecord | null) => Promise<void> | void;
  onEditRole?: (role: RoleRecord) => void;
}

/**
 * The role in the composer info row, beside the project and Linked content chips. Shown whenever the active
 * conversation or blank draft has a live role assignment.
 */
export class RoleChip {
  constructor(
    private readonly infoRow: ComposerInfoRow,
    private readonly deps: RoleChipDeps,
  ) {}

  refresh(): void {
    const { roleId, changeable } = this.deps.conversation.role;
    const role = this.deps.roles.get(roleId);
    if (!role || role.isArchived) {
      this.infoRow.setRole(null);
      return;
    }
    this.infoRow.setRole({
      label: role.name,
      icon: role.icon ?? DEFAULT_ROLE_ICON,
      ariaLabel: t('chat.roles.chipLabel', { name: role.name }),
      hasPopup: 'menu',
      disabled: !changeable,
      onActivate: anchorEl => this.showMenu(anchorEl, role),
    });
  }

  destroy(): void {
    this.infoRow.setRole(null);
  }

  private showMenu(anchorEl: HTMLElement, currentRole: RoleRecord): void {
    const { isDraft } = this.deps.conversation.role;
    const boundProviderId = this.deps.getProviderId();
    const candidates = this.deps.roles.list().filter(role => (
      !role.isArchived && (isDraft || !boundProviderId || role.providerId === boundProviderId)
    ));
    const menu = new Menu().setUseNativeMenu(false);
    for (const role of candidates) {
      menu.addItem((item) => {
        item.setTitle(role.name);
        if (role.id === currentRole.id) item.setChecked(true);
        item.onClick(() => { void this.deps.onSelectRole(role); });
      });
    }
    if (this.deps.onEditRole) {
      menu.addSeparator();
      menu.addItem((item) => {
        item.setTitle(t('chat.roles.menu.edit'));
        item.onClick(() => this.deps.onEditRole?.(currentRole));
      });
    }
    menu.addSeparator();
    menu.addItem((item) => {
      item.setTitle(t('chat.roles.noRole'));
      item.onClick(() => { void this.deps.onSelectRole(null); });
    });
    const rect = anchorEl.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchorEl.ownerDocument);
  }
}
