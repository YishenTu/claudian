import type { RoleRecord } from '@/core/types/role';

type RolePromptRecord = Pick<RoleRecord, 'name' | 'description' | 'instructions'>;

/** Session instructions for a role assignment; prepended ahead of project instructions. */
export function renderRoleInstructions(record: RolePromptRecord): string {
  const lines = ['## Role', '', `You are acting in the role **${record.name}**.`];
  const description = record.description.trim();
  if (description) {
    lines.push(`Role responsibility: ${description}`);
  }
  const instructions = record.instructions.trim() || 'None.';
  lines.push('', '### Role Instructions', '', instructions);
  return lines.join('\n');
}
