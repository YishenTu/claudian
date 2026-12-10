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

export interface RoleMentionTokenMatch<TRole> {
  readonly role: TRole;
  readonly index: number;
  readonly length: number;
  readonly fullMatch: string;
}

export interface FindRoleMentionTokensOptions {
  readonly isExistingChip?: (index: number, length: number) => boolean;
  readonly allowEndOfInput?: boolean;
}

export interface RoleDispatchStage<TRole> {
  readonly role: TRole | null;
  readonly prompt: string;
  readonly rawStageText: string;
}

export interface RoleDispatchPlan<TRole> {
  readonly mode: 'delegate' | 'pipeline';
  readonly stages: readonly RoleDispatchStage<TRole>[];
}

export interface ResolveRoleDispatchOptions {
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

function computeInlineCodeRanges(
  source: string,
  fencedRanges: ReadonlyArray<readonly [number, number]>,
): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  let cursor = 0;

  while (cursor < source.length) {
    if (isInsideRanges(cursor, fencedRanges) || source[cursor] !== '`') {
      cursor += 1;
      continue;
    }

    let tickLen = 1;
    while (cursor + tickLen < source.length && source[cursor + tickLen] === '`') {
      tickLen += 1;
    }

    let search = cursor + tickLen;
    let closeEnd = -1;
    while (search < source.length) {
      if (isInsideRanges(search, fencedRanges)) {
        search += 1;
        continue;
      }
      if (source[search] === '`') {
        let closeLen = 1;
        while (search + closeLen < source.length && source[search + closeLen] === '`') {
          closeLen += 1;
        }
        if (closeLen === tickLen) {
          closeEnd = search + closeLen;
          break;
        }
        search += closeLen;
        continue;
      }
      search += 1;
    }

    if (closeEnd !== -1) {
      ranges.push([cursor, closeEnd]);
      cursor = closeEnd;
      continue;
    }

    cursor += tickLen;
  }

  return ranges;
}

function computeExcludedRanges(source: string): Array<readonly [number, number]> {
  const fencedRanges = computeFencedRanges(source);
  return [...fencedRanges, ...computeInlineCodeRanges(source, fencedRanges)];
}

function isInsideRanges(offset: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (offset >= start && offset < end) return true;
  }
  return false;
}

function hasValidRoleTailBoundary(
  tail: string,
  allowEnd: boolean,
): boolean {
  if (tail.length === 0) return allowEnd;
  if (/^\s/.test(tail)) return true;
  if (/^(?:->|=>|→|➜)/.test(tail)) return true;
  if (/^[,;:!?()[\]{}<>'"，。；：！？（）【】《》、]/.test(tail)) return true;
  if (/^\.(?=$|\s|[,;:!?()[\]{}<>'"，。；：！？（）【】《》、])/.test(tail)) return true;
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

/**
 * Finds non-overlapping `@RoleName` tokens outside fenced and inline code.
 */
export function findRoleMentionTokens<
  TRole extends { readonly id: string; readonly name: string; readonly isArchived?: boolean },
>(
  input: string,
  roles: readonly TRole[],
  options?: FindRoleMentionTokensOptions,
): RoleMentionTokenMatch<TRole>[] {
  const candidates = sortRoleCandidates(roles);
  if (candidates.length === 0 || !input.includes('@')) return [];

  const excludedRanges = computeExcludedRanges(input);
  const matches: RoleMentionTokenMatch<TRole>[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const atIndex = input.indexOf('@', cursor);
    if (atIndex === -1) break;

    if (
      isInsideRanges(atIndex, excludedRanges)
      || (atIndex > 0 && /[A-Za-z0-9_./\\-]/.test(input[atIndex - 1]))
    ) {
      cursor = atIndex + 1;
      continue;
    }

    const afterAt = input.slice(atIndex + 1);
    const lowerAfterAt = afterAt.toLocaleLowerCase();
    let matched: RoleMentionTokenMatch<TRole> | null = null;

    for (const role of candidates) {
      const trimmedName = role.name.trim();
      if (!lowerAfterAt.startsWith(trimmedName.toLocaleLowerCase())) continue;

      const tokenLen = 1 + trimmedName.length;
      const tail = input.slice(atIndex + tokenLen);
      const allowEnd = Boolean(
        options?.allowEndOfInput || options?.isExistingChip?.(atIndex, tokenLen),
      );
      if (!hasValidRoleTailBoundary(tail, allowEnd)) continue;

      const fullMatch = input.slice(atIndex, atIndex + tokenLen);
      matched = {
        role,
        index: atIndex,
        length: tokenLen,
        fullMatch,
      };
      break;
    }

    if (matched) {
      matches.push(matched);
      cursor = atIndex + matched.length;
    } else {
      cursor = atIndex + 1;
    }
  }

  return matches;
}

const LEAD_IN_PREFIX_RE = /^(?:请|让|叫|由|找|问|给|把|麻烦|帮我|帮忙|请帮我|please|ask|let|have|tell)?[\s,，:：]*$/i;
const PRIMARY_CLAUSE_SPLIT_RE = /^([\s\S]+?(?:[。；;\n]+|[,，]+))\s*(?:然后|接着|之后|随后|接下来|最后|再(?=[让请找叫由给@])|then|next|after that)[,，\s]*(?:交给|交由|让|请|叫|由|找|问|给|把|麻烦)?[\s:：]*$/i;
const TRAILING_ARROW_RE = /[,，;；\s]*(->|=>|→|➜)[ \t]*$/;
const TRAILING_TRANSITION_RE = /[,，;；\s]*(?:然后|接着|之后|随后|接下来|最后|再(?=[让请找叫由给@])|then|next|and then)?[\s,，]*(?:交给|交由|让|请|叫|由|找|问|给|把|麻烦)?[\s:：]*$/i;
const CONJUNCTION_BETWEEN_ROLES_RE = /^(?:[ \t,，]*(?:和|与|跟|及|或者|以及|and|&|、)[ \t,，]*|[ \t,，]*)$/i;

function collapseAdjacentDispatchStages<TRole extends { readonly id: string }>(
  stages: RoleDispatchStage<TRole>[],
): RoleDispatchStage<TRole>[] {
  const collapsed: RoleDispatchStage<TRole>[] = [];
  for (const stage of stages) {
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.role?.id === stage.role?.id) {
      collapsed[collapsed.length - 1] = {
        role: prev.role,
        prompt: prev.prompt === stage.prompt ? prev.prompt : `${prev.prompt}\n${stage.prompt}`,
        rawStageText: `${prev.rawStageText}\n${stage.rawStageText}`,
      };
    } else {
      collapsed.push(stage);
    }
  }
  return collapsed;
}

function combinePrefixAndSuffixPrompt(prefix: string, suffix: string): string {
  const cleanPrefix = prefix.replace(/\s+$/, '');
  const cleanSuffix = suffix.replace(/^[\s:：]+/, '').trim();
  if (!cleanPrefix) return cleanSuffix;
  if (!cleanSuffix) return cleanPrefix;
  if (/[A-Za-z0-9]$/.test(cleanPrefix) && /^[A-Za-z0-9]/.test(cleanSuffix)) {
    return `${cleanPrefix} ${cleanSuffix}`;
  }
  return `${cleanPrefix}${cleanSuffix}`;
}

/**
 * Resolves single-turn role delegation or multi-stage dispatch plans from natural prose or `->` pipelines.
 */
export function resolveRoleDispatchPlan<
  TRole extends { readonly id: string; readonly name: string; readonly isArchived?: boolean },
>(
  input: string,
  roles: readonly TRole[],
  options?: ResolveRoleDispatchOptions,
): RoleDispatchPlan<TRole> | null {
  const tokens = findRoleMentionTokens(input, roles, { allowEndOfInput: true });
  if (tokens.length === 0) return null;

  const firstToken = tokens[0];
  const prefix = input.slice(0, firstToken.index);
  const arrowPrefixMatch = prefix.match(TRAILING_ARROW_RE);

  let prefixPrimaryPrompt: string | null = null;
  if (arrowPrefixMatch) {
    const beforeArrow = prefix.slice(0, arrowPrefixMatch.index).trim();
    if (beforeArrow.length > 0) {
      prefixPrimaryPrompt = beforeArrow;
    }
  } else {
    const clauseSplit = prefix.match(PRIMARY_CLAUSE_SPLIT_RE);
    if (clauseSplit) {
      const firstClause = clauseSplit[1].replace(/[,，;；]+$/, '').trim();
      if (firstClause.length > 0) {
        prefixPrimaryPrompt = firstClause;
      }
    }
  }

  if (tokens.length === 1 && !prefixPrimaryPrompt) {
    const rawSuffix = input.slice(firstToken.index + firstToken.length);
    const suffixPrompt = rawSuffix.replace(/^[\s:：]+/, '').trim();
    const prompt = LEAD_IN_PREFIX_RE.test(prefix.trim())
      ? suffixPrompt
      : combinePrefixAndSuffixPrompt(prefix, rawSuffix);
    if (prompt.length === 0) return null;
    return {
      mode: 'delegate',
      stages: [{
        role: firstToken.role,
        prompt,
        rawStageText: input.trim(),
      }],
    };
  }

  interface RawStageSegment {
    readonly role: TRole | null;
    readonly prompt: string;
    readonly rawStageText: string;
    readonly viaArrow: boolean;
    readonly joinedWithNextConjunction: boolean;
  }

  const rawStages: RawStageSegment[] = [];
  if (prefixPrimaryPrompt) {
    rawStages.push({
      role: null,
      prompt: prefixPrimaryPrompt,
      rawStageText: prefixPrimaryPrompt,
      viaArrow: false,
      joinedWithNextConjunction: false,
    });
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const nextToken = i + 1 < tokens.length ? tokens[i + 1] : null;
    const rawSliceStart = token.index + token.length;
    const rawSliceEnd = nextToken ? nextToken.index : input.length;
    const rawSlice = input.slice(rawSliceStart, rawSliceEnd);
    const viaArrow = i === 0
      ? Boolean(arrowPrefixMatch)
      : Boolean(rawSliceArrowBefore(input, tokens[i - 1], token));

    if (nextToken && CONJUNCTION_BETWEEN_ROLES_RE.test(rawSlice)) {
      rawStages.push({
        role: token.role,
        prompt: '',
        rawStageText: token.fullMatch,
        viaArrow,
        joinedWithNextConjunction: true,
      });
      continue;
    }

    const sliceWithoutLeadingSep = rawSlice.replace(/^[\s:：]+/, '');
    const trailingArrow = sliceWithoutLeadingSep.match(TRAILING_ARROW_RE);
    let cleanedPrompt = trailingArrow
      ? sliceWithoutLeadingSep.slice(0, trailingArrow.index).trim()
      : nextToken
        ? sliceWithoutLeadingSep.replace(TRAILING_TRANSITION_RE, '').trim()
        : sliceWithoutLeadingSep.trim();

    if (
      cleanedPrompt.length === 0
      && rawStages.length > 0
      && viaArrow
    ) {
      cleanedPrompt = options?.fallbackStagePrompt?.(token.role)?.trim() ?? '';
    }

    const rawStageText = input.slice(token.index, rawSliceEnd)
      .replace(TRAILING_ARROW_RE, '')
      .trim();

    rawStages.push({
      role: token.role,
      prompt: cleanedPrompt,
      rawStageText: rawStageText || token.fullMatch,
      viaArrow,
      joinedWithNextConjunction: false,
    });
  }

  // Propagate shared trailing prompt backwards across coordinate conjunctions (`@A 和 @B 任务`)
  for (let i = rawStages.length - 2; i >= 0; i--) {
    if (rawStages[i].joinedWithNextConjunction && rawStages[i].prompt.length === 0) {
      const nextPrompt = rawStages[i + 1].prompt;
      if (nextPrompt.length > 0) {
        rawStages[i] = {
          ...rawStages[i],
          prompt: nextPrompt,
          rawStageText: `${rawStages[i].rawStageText} ${nextPrompt}`,
        };
      }
    }
  }

  // If the first role stage had non-lead-in prefix context (e.g. `关于酒单，@A 出方案 -> @B 挑刺`), prepend context cleanly
  if (!prefixPrimaryPrompt && !LEAD_IN_PREFIX_RE.test(prefix.trim())) {
    const cleanPrefix = prefix.trim();
    if (cleanPrefix.length > 0 && rawStages.length > 0 && rawStages[0].role !== null) {
      rawStages[0] = {
        ...rawStages[0],
        prompt: combinePrefixAndSuffixPrompt(cleanPrefix, rawStages[0].prompt),
      };
    }
  }

  for (const stage of rawStages) {
    if (stage.prompt.trim().length === 0) {
      return null;
    }
  }

  const collapsed = collapseAdjacentDispatchStages(
    rawStages.map(({ role, prompt, rawStageText }) => ({ role, prompt, rawStageText })),
  );
  if (collapsed.length === 0) return null;
  if (collapsed.length === 1) {
    if (collapsed[0].role === null) return null;
    return { mode: 'delegate', stages: collapsed };
  }

  return {
    mode: 'pipeline',
    stages: collapsed,
  };
}

function rawSliceArrowBefore<TRole>(
  source: string,
  previousToken: RoleMentionTokenMatch<TRole>,
  currentToken: RoleMentionTokenMatch<TRole>,
): boolean {
  const between = source.slice(previousToken.index + previousToken.length, currentToken.index);
  return TRAILING_ARROW_RE.test(between);
}
