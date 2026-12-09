import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import { renderRoleInstructions } from '@/core/prompt/rolePrompt';
import type { Conversation, ProjectReader, RoleReader } from '@/core/types';

/**
 * Member instructions for the conversation's live role and project; otherwise none. Main turns resolve them
 * each turn; a side chat renders its parent's once at start, since its ephemeral session cannot change prompt.
 */
export function resolveSessionInstructions(
  projects: Pick<ProjectReader, 'get'>,
  conversation: Pick<Conversation, 'projectId' | 'roleId'> | null | undefined,
  roles?: Pick<RoleReader, 'get'>,
): string | undefined {
  const sections: string[] = [];
  const role = roles?.get(conversation?.roleId);
  if (role && !role.isArchived) sections.push(renderRoleInstructions(role));
  const project = projects.get(conversation?.projectId);
  if (project) sections.push(renderProjectMemberInstructions(project));
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}
