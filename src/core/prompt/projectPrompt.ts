import type { ProjectRecord } from '@/core/types/project';

type ProjectPromptRecord = Pick<ProjectRecord, 'id' | 'name' | 'instructions' | 'memoryPath'>;

export function renderProjectMemberInstructions(record: ProjectPromptRecord, mode: 'chat' | 'experimental-chat' = 'chat'): string {
  const instructions = record.instructions.trim();
  const guidance = instructions ? `## Project Instructions\n\n${instructions}` : '';
  // Experimental sessions discover live project details through the context tool.
  if (mode === 'experimental-chat') return guidance;

  return [`## Project

This chat belongs to **${record.name}** (\`${record.id}\`). Read the shared project memory at \`${record.memoryPath}\` first. Use it to guide the work and assess the outcome. Follow the user’s latest instructions.

Update the shared record only when something lasting changes. Keep goals, scope, requirements, constraints, acceptance criteria and open questions current. Distinguish assumptions from requirements. Record decisions and reasons, marking superseded decisions. Keep verified progress, next steps and blockers in **State** and failed approaches and reasons in **Dead ends**.

Re-read the file before editing and make targeted changes. Mention or link it in replies only when asked.

When looking for related chats, limit the search to this project unless the work spans projects. When the user asks for coordination, send the receiving agent a self-contained request with the relevant paths and constraints.`, guidance].filter(Boolean).join('\n\n');
}
