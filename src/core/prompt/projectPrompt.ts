import type { ProjectRecord } from '@/core/types/project';

type ProjectPromptRecord = Pick<ProjectRecord, 'id' | 'name' | 'instructions' | 'memoryPath'>;

function formatInstructions(instructions: string): string {
  return instructions.trim() || 'None.';
}

const CHAT_MEMORY = `Read it first and use it to guide your work and to assess whether the work meets the intended outcome. Treat the user's latest instructions as authoritative.

Keep it current as the user clarifies their intent: the project's goal, expected behavior, scope, constraints, acceptance criteria, and unresolved questions. Keep it concise. Distinguish explicit requirements from assumptions.

Record decisions with their reasons; mark superseded ones rather than deleting them. Keep a State section on progress toward the goal: what is done and verified, what remains, and any blockers. Keep a Dead ends section listing failed approaches and why. Update it when something durable changes: a requirement, a decision, a milestone, a dead end, or a handoff. Leave it alone on turns that change none of these.`;

const COLLABORATION_MEMORY = 'Read it for shared context. Record decisions, constraints and knowledge that apply beyond this collaboration. Keep task progress, open work and dead ends in the shared `Task.md` for this collaboration. Organize the notes as needed. Link them when useful and avoid duplicating details.';

/** A collaboration keeps its own task continuity while sharing the project's instructions and memory. */
export function renderProjectMemberInstructions(record: ProjectPromptRecord, mode: 'chat' | 'collaboration' = 'chat'): string {
  const collaboration = mode === 'collaboration';
  const delegation = collaboration
    ? 'Omit `projectId` to delegate within this collaboration. Passing a different project ID starts an independent session in that project.'
    : 'Sessions you start with `claudian_create_session` join this project unless you pass another project\'s `projectId`.';
  return `## Project

This session is a member of the Claudian project **${record.name}**. A project is a group of sessions working toward one goal.

### Project Instructions

${formatInstructions(record.instructions)}

### Project Memory

\`${record.memoryPath}\` (Vault-relative) is the project's shared memory file. ${collaboration ? COLLABORATION_MEMORY : CHAT_MEMORY}

Other sessions in the project read and edit this file too. Re-read it right before editing, and make targeted edits to the part you are changing rather than rewriting the file.

This file is your working memory. Do not mention, cite, or link it in replies to the user unless they ask about it.

### Working With Other Sessions

- To find other sessions in this project, call \`claudian_list_destinations\` with \`projectId: "${record.id}"\`. Use \`claudian_read_session\` to read one.
- When asked to hand off, delegate, or coordinate work, start a session with \`claudian_create_session\` or message an existing session with \`claudian_send_message\`. For both tools, messages must be self-contained because the recipient cannot see this conversation.
- ${delegation}`;
}
