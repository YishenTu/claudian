import type { RoleRecord } from '@/core/types/role';

type RolePromptRecord = Pick<RoleRecord, 'name' | 'description' | 'instructions'>;

export interface LeadingRoleMentionMatch<TRole> {
  readonly role: TRole;
  readonly remainingText: string;
}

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

/**
 * Matches a leading `@RoleName <prompt>` invocation at the start of composer text.
 * Matches longer role names first (case-insensitively) and requires non-empty trailing text.
 */
export function resolveLeadingRoleMention<
  TRole extends { readonly id: string; readonly name: string; readonly isArchived?: boolean },
>(input: string, roles: readonly TRole[]): LeadingRoleMentionMatch<TRole> | null {
  const trimmedLeading = input.replace(/^[ \t]+/, '');
  if (!trimmedLeading.startsWith('@')) return null;

  const afterAt = trimmedLeading.slice(1);
  const lowerAfterAt = afterAt.toLocaleLowerCase();
  const candidates = roles
    .filter(role => !role.isArchived && role.name.trim().length > 0)
    .sort((left, right) => right.name.trim().length - left.name.trim().length);

  for (const role of candidates) {
    const trimmedName = role.name.trim();
    if (!lowerAfterAt.startsWith(trimmedName.toLocaleLowerCase())) continue;

    const suffix = afterAt.slice(trimmedName.length);
    const separatorMatch = suffix.match(/^([\s:：]+)([\s\S]*)$/);
    if (!separatorMatch) continue;

    const remainingText = separatorMatch[2].trimStart();
    if (remainingText.trim().length === 0) continue;

    return { role, remainingText };
  }

  return null;
}
