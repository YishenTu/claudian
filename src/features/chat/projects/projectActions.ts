import type { ProjectRecord } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { ProjectEditorModal } from '@/features/chat/projects/ProjectEditorModal';
import { ProjectMemoryModal } from '@/features/chat/projects/ProjectMemoryModal';
import { runSessionAction } from '@/features/chat/utils/runSessionAction';
import { t } from '@/i18n/i18n';
import { confirm } from '@/shared/modals/ConfirmModal';

/** What project UI needs from the chat host: modals and the project owner. */
export type ProjectUIHost = Pick<ChatFeatureHost, 'app' | 'projects'>;

/** Deletion also moves the project's members out through the conversation owner. */
export type ProjectDeletionHost = ProjectUIHost & Pick<ChatFeatureHost, 'conversationLifecycle' | 'getConversationList'>;

export function openProjectMemory(host: ProjectUIHost, project: ProjectRecord): void {
  new ProjectMemoryModal(host.app, { project, memory: host.projects }).open();
}

export function editProject(host: ProjectUIHost, project: ProjectRecord): void {
  new ProjectEditorModal(host.app, {
    project,
    // Another window may have committed unrelated changes since this editor opened.
    save: input => host.projects.update(project.id, {
      ...(input.name !== project.name ? { name: input.name } : {}),
      ...(input.instructions !== project.instructions ? { instructions: input.instructions } : {}),
      ...(input.memoryPath !== project.memoryPath ? { memoryPath: input.memoryPath } : {}),
      ...((input.icon ?? '') !== (project.icon ?? '') ? { icon: input.icon ?? null } : {}),
      ...(input.color !== project.color ? { color: input.color ?? null } : {}),
    }),
    openMemory: () => openProjectMemory(host, project),
  }).open();
}

/**
 * Creates a project from the editor. `afterCreate` runs once the project exists, outside the modal,
 * so its failure cannot be mistaken for a failed creation and retried into a duplicate.
 */
export function createProject(
  host: ProjectUIHost,
  afterCreate?: { run: (project: ProjectRecord) => Promise<void>; failureMessage: string },
): void {
  new ProjectEditorModal(host.app, {
    project: null,
    save: async (input) => {
      const project = await host.projects.create(input);
      if (afterCreate) runSessionAction(() => afterCreate.run(project), afterCreate.failureMessage);
    },
  }).open();
}

/**
 * Deletes the project after confirmation, with its memory file. Its sessions stay and leave the project once it can
 * no longer be joined.
 */
export async function deleteProject(host: ProjectDeletionHost, project: ProjectRecord): Promise<void> {
  const confirmed = await confirm(
    host.app,
    t('chat.projects.deleteConfirm', { name: project.name }),
    t('common.delete'),
  );
  if (!confirmed) return;
  await host.projects.delete(project.id);
  const memberIds = host.getConversationList()
    .filter(conversation => conversation.projectId === project.id)
    .map(conversation => conversation.id);
  if (memberIds.length > 0) await host.conversationLifecycle.setPlacement(memberIds, { projectId: null });
}
