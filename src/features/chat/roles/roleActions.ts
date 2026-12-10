import { Notice } from 'obsidian';

import type { RoleCreateInput, RoleRecord } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import {
  type RoleEditorInitialSelection,
  RoleEditorModal,
} from '@/features/chat/roles/RoleEditorModal';
import { buildRecommendedRolePresets } from '@/features/chat/roles/rolePresets';
import { t } from '@/i18n/i18n';

export type RoleUIHost = Pick<
  ChatFeatureHost,
  'app' | 'settings' | 'roles' | 'getActiveEnvironmentVariables'
>;

export function openCreateRoleModal(
  host: RoleUIHost,
  options: {
    initialSelection?: RoleEditorInitialSelection;
    onSaved?: (role: RoleRecord) => void | Promise<void>;
  } = {},
): void {
  new RoleEditorModal(host.app, {
    role: null,
    settings: host.settings,
    getEnvironmentVariables: providerId => host.getActiveEnvironmentVariables(providerId),
    initialSelection: options.initialSelection,
    save: async (input) => {
      const created = await host.roles.create(input);
      await options.onSaved?.(created);
    },
  }).open();
}

export function openEditRoleModal(
  host: RoleUIHost,
  role: RoleRecord,
  options: {
    onUpdated?: () => void | Promise<void>;
    onDeleted?: (deletedRoleId: string) => void | Promise<void>;
  } = {},
): void {
  new RoleEditorModal(host.app, {
    role,
    settings: host.settings,
    getEnvironmentVariables: providerId => host.getActiveEnvironmentVariables(providerId),
    save: async (input: RoleCreateInput) => {
      const nextDescription = input.description ?? '';
      await host.roles.update(role.id, {
        ...(input.name !== role.name ? { name: input.name } : {}),
        ...(nextDescription !== role.description ? { description: nextDescription } : {}),
        ...(input.instructions !== role.instructions ? { instructions: input.instructions } : {}),
        ...(input.providerId !== role.providerId ? { providerId: input.providerId } : {}),
        ...(input.model !== role.model ? { model: input.model } : {}),
        ...((input.reasoning ?? '') !== (role.reasoning ?? '') ? { reasoning: input.reasoning ?? null } : {}),
        ...((input.permissionMode ?? '') !== (role.permissionMode ?? '')
          ? { permissionMode: input.permissionMode ?? null }
          : {}),
        ...((input.icon ?? '') !== (role.icon ?? '') ? { icon: input.icon ?? null } : {}),
        ...(input.color !== role.color ? { color: input.color ?? null } : {}),
      });
      await options.onUpdated?.();
    },
    deleteRole: async () => {
      await host.roles.delete(role.id);
      await options.onDeleted?.(role.id);
    },
  }).open();
}

export async function importRecommendedRolePresets(host: Pick<ChatFeatureHost, 'settings' | 'roles'>): Promise<number> {
  const existingNames = new Set(
    host.roles.list()
      .filter(role => !role.isArchived)
      .map(role => role.name.trim().toLowerCase()),
  );
  const candidates = buildRecommendedRolePresets(host.settings)
    .filter(preset => !existingNames.has(preset.name.trim().toLowerCase()));

  let createdCount = 0;
  for (const preset of candidates) {
    await host.roles.create(preset);
    existingNames.add(preset.name.trim().toLowerCase());
    createdCount += 1;
  }

  new Notice(
    createdCount > 0
      ? t('chat.roles.presetsImported', { count: String(createdCount) })
      : t('chat.roles.presetsAllExist'),
  );
  return createdCount;
}
