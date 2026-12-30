import type { ProjectRecord } from '@/core/types/project';

type ProjectPromptRecord = Pick<ProjectRecord, 'id' | 'name' | 'instructions' | 'memoryPath'>;

function formatInstructions(instructions: string): string {
  return instructions.trim() || 'None.';
}

const CHAT_MEMORY = `Read it first and use it to guide your work and to assess whether the work meets the intended outcome. Treat the user's latest instructions as authoritative.

Keep it current as the user clarifies their intent: the project's goal, expected behavior, scope, constraints, acceptance criteria, and unresolved questions. Keep it concise. Distinguish explicit requirements from assumptions.

Record decisions with their reasons; mark superseded ones rather than deleting them. Keep a State section on progress toward the goal: what is done and verified, what remains, and any blockers. Keep a Dead ends section listing failed approaches and why. Update it when something durable changes: a requirement, a decision, a milestone, a dead end, or a handoff. Leave it alone on turns that change none of these.`;

const EXPERIMENTAL_CHAT_MEMORY = 'Read and maintain it as the main record for project-wide goals, decisions, constraints, progress and open questions. Use `Task.md` only for work specific to this chat. If an update belongs in both notes, record it once in project memory. Link to that entry from `Task.md` when useful.';

/** Experimental Chat tracks its own progress while sharing the project's instructions and memory. */
export function renderProjectMemberInstructions(record: ProjectPromptRecord, mode: 'chat' | 'experimental-chat' = 'chat'): string {
  const experimental = mode === 'experimental-chat';
  const delegation = experimental
    ? 'Delegates share this chat’s project. Use `new_chat` or `quick_chat` for a separate conversation. Omit `projectId` to stay in this project or pass a different one.'
    : 'Sessions you start with `claudian_create_session` join this project unless you pass another project\'s `projectId`.';
  return `## Project

This session is a member of the Claudian project **${record.name}**. A project is a group of sessions working toward one goal.

### Project Instructions

${formatInstructions(record.instructions)}

### Project Memory

\`${record.memoryPath}\` (Vault-relative) is the project's shared memory file. ${experimental ? EXPERIMENTAL_CHAT_MEMORY : CHAT_MEMORY}

Other sessions in the project read and edit this file too. Re-read it right before editing, and make targeted edits to the part you are changing rather than rewriting the file.

This file is your working memory. Do not mention, cite, or link it in replies to the user unless they ask about it.

### Working With Other Sessions

- To find other sessions in this project, call \`claudian_list_destinations\` with \`projectId: "${record.id}"\`. Use \`claudian_read_session\` to read one.
- When asked to hand off, delegate, or coordinate work, start a session with \`claudian_create_session\` or message an existing session with \`claudian_send_message\`. For both tools, messages must be self-contained because the recipient cannot see this conversation.
- ${delegation}`;
}
