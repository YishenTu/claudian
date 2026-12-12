import { TOOL_BASH, TOOL_DELETE, TOOL_EDIT, TOOL_GREP, TOOL_WRITE } from '@/core/tools/toolNames';
import {
  normalizeKiroToolName,
  resolveKiroRawToolName,
} from '@/providers/kiro/normalization/kiroToolNormalization';

describe('normalizeKiroToolName', () => {
  it('passes through a real observed title verbatim (kiro-cli 3.9.0 reports "Write File", not "fs_write")', () => {
    // Verified: kiro-cli's real `tool_call` for a file write carries title "Write File",
    // kind "edit", and rawInput {path, text} — not a `fs_write`/`command` shape. The raw-name
    // map below never actually matches this; ACP's title/kind pair already carries the useful
    // information, which is why this falls through to the literal title.
    expect(normalizeKiroToolName('Write File')).toBe('Write File');
  });

  it('maps known snake_case native identifiers to shared TOOL_* constants', () => {
    expect(normalizeKiroToolName('execute_bash')).toBe(TOOL_BASH);
    expect(normalizeKiroToolName('grep_search')).toBe(TOOL_GREP);
  });

  it('resolves fs_write to Write only for a create command, Edit otherwise', () => {
    expect(normalizeKiroToolName('fs_write', { command: 'create' })).toBe(TOOL_WRITE);
    expect(normalizeKiroToolName('fs_write', { command: 'str_replace' })).toBe(TOOL_EDIT);
    expect(normalizeKiroToolName('fs_write')).toBe(TOOL_EDIT);
  });

  it('resolves fs_delete to Delete', () => {
    expect(normalizeKiroToolName('fs_delete')).toBe(TOOL_DELETE);
  });

  it('falls back to the trimmed literal name for anything unrecognized', () => {
    expect(normalizeKiroToolName('some_future_tool')).toBe('some_future_tool');
    expect(normalizeKiroToolName('  spaced  ')).toBe('spaced');
    expect(normalizeKiroToolName(undefined)).toBe('tool');
  });
});

describe('resolveKiroRawToolName', () => {
  it('prefers a title over a kind, and keeps the first title stable once set', () => {
    const fromKind = resolveKiroRawToolName(undefined, { kind: 'execute' });
    expect(fromKind).toEqual({ provenance: 'kind', rawName: 'execute' });

    const fromTitle = resolveKiroRawToolName(fromKind, { title: 'Run Command' });
    expect(fromTitle).toEqual({ provenance: 'title', rawName: 'Run Command' });

    // A later update with only a kind must not override an established title.
    expect(resolveKiroRawToolName(fromTitle, { kind: 'other' })).toEqual(fromTitle);
  });

  it('falls back to "tool" when neither title nor kind nor a prior value is available', () => {
    expect(resolveKiroRawToolName(undefined, {})).toEqual({ provenance: 'fallback', rawName: 'tool' });
  });
});
