import type { RoleRecord } from '@/core/types/role';

type RolePromptRecord = Pick<RoleRecord, 'name' | 'description' | 'instructions'>;

export interface LeadingRoleMentionMatch<TRole> {
  readonly role: TRole;
  readonly remainingText: string;
}

export interface RolePipelineStage<TRole> {
  readonly role: TRole;
  readonly prompt: string;
  readonly rawStageText: string;
}

export interface ParseRolePipelineOptions {
  readonly fallbackStagePrompt?: (role: { readonly name: string }) => string;
}

interface MatchedRoleAt<TRole> {
  readonly role: TRole;
  readonly contentOffset: number;
  readonly hasExplicitTextBoundary: boolean;
}

function sortRoleCandidates<TRole extends { readonly id: string; readonly name: string; readonly isArchived?: boolean }>(
  roles: readonly TRole[],
): TRole[] {
  return roles
    .filter(role => !role.isArchived && role.name.trim().length > 0)
    .sort((left, right) => right.name.trim().length - left.name.trim().length);
}

function matchRoleAt<TRole extends { readonly name: string }>(
  source: string,
  atOffset: number,
  candidates: readonly TRole[],
): MatchedRoleAt<TRole> | null {
  if (source[atOffset] !== '@') return null;
  const afterAt = source.slice(atOffset + 1);
  const lowerAfterAt = afterAt.toLocaleLowerCase();

  for (const role of candidates) {
    const trimmedName = role.name.trim();
    if (!lowerAfterAt.startsWith(trimmedName.toLocaleLowerCase())) continue;

    const tail = afterAt.slice(trimmedName.length);
    if (tail.length === 0) {
      return {
        role,
        contentOffset: source.length,
        hasExplicitTextBoundary: false,
      };
    }

    const colonMatch = tail.match(/^[ \t]*[:：][ \t]*/);
    if (colonMatch) {
      return {
        role,
        contentOffset: atOffset + 1 + trimmedName.length + colonMatch[0].length,
        hasExplicitTextBoundary: true,
      };
    }

    const spaceMatch = tail.match(/^\s+/);
    if (spaceMatch) {
      return {
        role,
        contentOffset: atOffset + 1 + trimmedName.length + spaceMatch[0].length,
        hasExplicitTextBoundary: true,
      };
    }
  }

  return null;
}

function computeFencedRanges(source: string): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  let fenceChar = '';
  let fenceLen = 0;
  let fenceStart = -1;
  let lineStart = 0;

  while (lineStart <= source.length) {
    const newlineIdx = source.indexOf('\n', lineStart);
    const lineEnd = newlineIdx === -1 ? source.length : newlineIdx + 1;
    const rawLine = source.slice(lineStart, newlineIdx === -1 ? source.length : newlineIdx).replace(/\r$/, '');
    const fenceMatch = rawLine.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceStart = lineStart;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && rawLine.slice(fenceMatch[0].length).trim() === '') {
        ranges.push([fenceStart, lineEnd]);
        fenceChar = '';
        fenceLen = 0;
        fenceStart = -1;
      }
    }
    if (newlineIdx === -1) break;
    lineStart = newlineIdx + 1;
  }

  if (fenceStart !== -1) {
    ranges.push([fenceStart, source.length]);
  }
  return ranges;
}

function isInsideRanges(offset: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (offset >= start && offset < end) return true;
  }
  return false;
}

/**
 * Matches 2+ ordered `@Role` stages chained by `->` / `=>` / `→` / `➜` arrows or newline-leading `@Role` blocks.
 * Ignores triggers inside fenced code blocks and non-role `@file`/`@session` mentions.
 */
export function parseRolePipeline<
  TRole extends { readonly id: string; readonly name: string; readonly isArchived?: boolean },
>(
  input: string,
  roles: readonly TRole[],
  options?: ParseRolePipelineOptions,
): RolePipelineStage<TRole>[] | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('@')) return null;

  const candidates = sortRoleCandidates(roles);
  if (candidates.length === 0) return null;

  const first = matchRoleAt(trimmed, 0, candidates);
  if (!first || !first.hasExplicitTextBoundary) return null;

  const fencedRanges = computeFencedRanges(trimmed);
  interface StageBoundary {
    readonly role: TRole;
    readonly roleStart: number;
    readonly contentStart: number;
    readonly viaArrow: boolean;
    readonly cutEnd: number;
  }

  const stages: StageBoundary[] = [{
    role: first.role,
    roleStart: 0,
    contentStart: first.contentOffset,
    viaArrow: false,
    cutEnd: 0,
  }];

  let cursor = first.contentOffset;
  while (cursor < trimmed.length) {
    if (isInsideRanges(cursor, fencedRanges)) {
      cursor += 1;
      continue;
    }

    const ch = trimmed[cursor];
    const remaining = trimmed.slice(cursor);

    const arrowMatch = (ch === '-' || ch === '=' || ch === '→' || ch === '➜')
      && !(cursor > 0 && trimmed[cursor - 1] === '-')
      ? remaining.match(/^(?:->|=>|→|➜)[ \t]*@/)
      : null;
    if (arrowMatch) {
      const atOffset = cursor + arrowMatch[0].length - 1;
      const matched = matchRoleAt(trimmed, atOffset, candidates);
      if (matched) {
        let cutEnd = cursor;
        while (cutEnd > stages[stages.length - 1].contentStart && /\s/.test(trimmed[cutEnd - 1])) {
          cutEnd -= 1;
        }
        stages.push({
          role: matched.role,
          roleStart: atOffset,
          contentStart: matched.contentOffset,
          viaArrow: true,
          cutEnd,
        });
        cursor = matched.contentOffset;
        continue;
      }
    }

    if (ch === '\n') {
      const wsAfterNewline = remaining.match(/^\n[ \t]*@/);
      if (wsAfterNewline) {
        const atOffset = cursor + wsAfterNewline[0].length - 1;
        const matched = matchRoleAt(trimmed, atOffset, candidates);
        if (matched && matched.hasExplicitTextBoundary) {
          let cutEnd = cursor;
          while (cutEnd > stages[stages.length - 1].contentStart && /\r/.test(trimmed[cutEnd - 1])) {
            cutEnd -= 1;
          }
          stages.push({
            role: matched.role,
            roleStart: atOffset,
            contentStart: matched.contentOffset,
            viaArrow: false,
            cutEnd,
          });
          cursor = matched.contentOffset;
          continue;
        }
      }
    }

    cursor += 1;
  }

  if (stages.length < 2) return null;

  const resolved: RolePipelineStage<TRole>[] = [];
  for (let index = 0; index < stages.length; index++) {
    const stage = stages[index];
    const nextCut = index + 1 < stages.length ? stages[index + 1].cutEnd : trimmed.length;
    const rawPrompt = trimmed.slice(stage.contentStart, Math.max(stage.contentStart, nextCut)).trim();
    const prompt = rawPrompt.length > 0
      ? rawPrompt
      : (index > 0 && stage.viaArrow ? (options?.fallbackStagePrompt?.(stage.role)?.trim() ?? '') : '');
    if (prompt.length === 0) return null;

    const rawEnd = index + 1 < stages.length ? stages[index + 1].cutEnd : trimmed.length;
    resolved.push({
      role: stage.role,
      prompt,
      rawStageText: trimmed.slice(stage.roleStart, Math.max(stage.roleStart, rawEnd)).trim(),
    });
  }

  return resolved;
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
