import type { ProjectReader, RoleReader } from '@/core/types';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { DraftSeed } from '@/features/chat/tabs/types';

/** The raw project a session belongs to, or its blank draft is seeded with. */
export function sessionProjectId(runtime: ChatSessionRuntime): string | undefined {
  return runtime.model.conversationController.project.projectId;
}

/** The raw role a session belongs to, or its blank draft is seeded with. */
export function sessionRoleId(runtime: ChatSessionRuntime): string | undefined {
  return runtime.model.conversationController.role.roleId;
}

/**
 * What New starts from the session the user is in: a draft in that session's live, unarchived project, or a draft
 * with no project. Explicit seeds (a project row's New, Linked content) do not pass through here.
 */
export function inheritedDraftSeed(
  projects: Pick<ProjectReader, 'get'>,
  source: { readonly session: { readonly runtime: ChatSessionRuntime } } | null | undefined,
  roles?: Pick<RoleReader, 'get'>,
): DraftSeed {
  const project = source ? projects.get(sessionProjectId(source.session.runtime)) : null;
  const role = source && roles ? roles.get(sessionRoleId(source.session.runtime)) : null;
  return {
    ...(project && !project.isArchived ? { projectId: project.id } : {}),
    ...(role && !role.isArchived ? { roleId: role.id } : {}),
  };
}
