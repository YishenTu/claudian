import { setIcon } from 'obsidian';

import type { ToolCallInfo } from '@/core/types';
import { t } from '@/i18n/i18n';

/** A tool call's status, or `cancelled` for a call whose agent a stop ended. */
export type ToolStatusShown = ToolCallInfo['status'] | 'cancelled';

const STATUS_ICONS: Partial<Record<ToolStatusShown, string>> = {
  completed: 'check',
  error: 'x',
  blocked: 'shield-off',
  cancelled: 'ban',
};

/** Replaces a tool status indicator's class, label and icon; running shows no icon. */
export function setToolStatus(
  statusEl: HTMLElement,
  status: ToolStatusShown,
  baseClass: string,
  ariaLabel = t(`chat.tools.status.${status}`),
): void {
  statusEl.className = baseClass;
  statusEl.empty();
  statusEl.addClass(`status-${status}`);
  statusEl.setAttribute('aria-label', ariaLabel);
  const icon = STATUS_ICONS[status];
  if (icon) setIcon(statusEl, icon);
}
