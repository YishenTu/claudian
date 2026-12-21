import type { ProjectRecord } from '@/core/types/project';

type ProjectPromptRecord = Pick<ProjectRecord, 'name' | 'instructions' | 'memoryPath'>;

function formatInstructions(instructions: string): string {
  return instructions.trim() || 'None.';
}

/** Session instructions for a project member; appended after Custom Instructions. */
export function renderProjectMemberInstructions(record: ProjectPromptRecord): string {
  return `## Project

This session is a member of the Claudian project **${record.name}**. A project is a group of sessions working toward one goal.

### Project Instructions

${formatInstructions(record.instructions)}

### Project Memory

\`${record.memoryPath}\` (Vault-relative) is the project's shared memory file. Read it first and use it to guide your work and to assess whether the work meets the intended outcome. Treat the user's latest instructions as authoritative.

Keep it current as the user clarifies their intent: the project's goal, expected behavior, scope, constraints, acceptance criteria, and unresolved questions. Keep it concise. Distinguish explicit requirements from assumptions.

Record decisions with their reasons; mark superseded ones rather than deleting them. Keep a State section on progress toward the goal: what is done and verified, what remains, and any blockers. Keep a Dead ends section listing failed approaches and why. Update it when something durable changes: a requirement, a decision, a milestone, a dead end, or a handoff. Leave it alone on turns that change none of these.

Other sessions in the project read and edit this file too. Re-read it right before editing, and make targeted edits to the part you are changing rather than rewriting the file.

This file is your working memory. Do not mention, cite, or link it in replies to the user unless they ask about it.

### Working With Other Sessions

- When asked to find or check on other sessions in this project, use \`claudian_list_destinations\` with \`includeProjects: true\`, then filter by the current \`projectId\`, and \`claudian_read_session\` to read one.
- To message an existing session, use \`claudian_send_message\`. Messages must be self-contained; the recipient cannot see this conversation.
- Sessions you start with \`claudian_create_session\` join this project unless you pass another project's \`projectId\`.`;
}
