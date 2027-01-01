import { parseYaml } from 'obsidian';

import { stripSurroundingQuotes } from '@/utils/strings';

export const FRONTMATTER_PATTERN = /^\uFEFF?---\r?\n([\s\S]*?)(?:\r?\n|(?<=\r?\n))---[ \t]*(?:\r?\n|$)([\s\S]*)$/;
const VALID_KEY_PATTERN = /^[\w-]+$/;

function isValidKey(key: string): boolean {
  return key.length > 0 && VALID_KEY_PATTERN.test(key);
}

function parseScalarValue(rawValue: string): unknown {
  const value = rawValue.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '') return null;
  if (!Number.isNaN(Number(value))) return Number(value);
  // Only a single flow sequence is a list; `[a] [b]` (e.g. an argument hint) stays a string.
  if (value.startsWith('[') && value.endsWith(']') && !/[[\]]/.test(value.slice(1, -1))) {
    return value
      .slice(1, -1)
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
      .map(item => stripSurroundingQuotes(item));
  }
  return stripSurroundingQuotes(value);
}

/** One malformed argument hint must not flatten the other fields on save. */
function parseFrontmatterFallback(yamlContent: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const block of yamlContent.split(/\r?\n(?=[\w-]+:)/)) {
    try {
      const parsed: unknown = parseYaml(block);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (isValidKey(key)) result[key] = value;
        }
      }
    } catch {
      Object.assign(result, parseLooseFields(block));
    }
  }
  return result;
}

function parseLooseFields(yamlContent: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlContent.split(/\r?\n/);
  // A bare key stays empty unless a list follows. Write through so the last key needs no flush.
  let pending: { key: string; values: unknown[] } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (pending && trimmed.startsWith('- ')) {
      pending.values.push(parseScalarValue(trimmed.slice(2)));
      result[pending.key] = pending.values;
      continue;
    }
    pending = null;

    const colonIndex = trimmed.indexOf(': ');
    if (colonIndex === -1) {
      if (trimmed.endsWith(':')) {
        const key = trimmed.slice(0, -1).trim();
        if (isValidKey(key)) {
          result[key] = '';
          pending = { key, values: [] };
        }
      }
      continue;
    }

    const key = trimmed.slice(0, colonIndex).trim();
    if (!isValidKey(key)) continue;
    result[key] = parseScalarValue(trimmed.slice(colonIndex + 2));
  }

  return result;
}

export function parseFrontmatter(
  content: string
): { frontmatter: Record<string, unknown>; body: string } | null {
  const match = content.match(FRONTMATTER_PATTERN);
  if (!match) return null;

  try {
    const parsed: unknown = parseYaml(match[1]);
    if (Array.isArray(parsed) || (parsed !== null && parsed !== undefined && typeof parsed !== 'object')) {
      return null;
    }
    return {
      frontmatter: (parsed as Record<string, unknown>) ?? {},
      body: match[2],
    };
  } catch {
    const fallbackParsed = parseFrontmatterFallback(match[1]);
    if (Object.keys(fallbackParsed).length > 0) {
      return {
        frontmatter: fallbackParsed,
        body: match[2],
      };
    }
    return null;
  }
}
