import { type CursorContext, formatEditorContext } from '@/core/prompt/editorContext';
import { appendContextFiles } from '@/core/prompt/promptContext';

import { getTodayDate } from '../../utils/date';

export type InlineEditMode = 'selection' | 'cursor';

export interface InlineEditSelectionRequest {
  mode: 'selection';
  instruction: string;
  notePath: string;
  selectedText: string;
  startLine?: number;
  lineCount?: number;
  contextFiles?: string[];
}

export interface InlineEditCursorRequest {
  mode: 'cursor';
  instruction: string;
  notePath: string;
  cursorContext: CursorContext;
  contextFiles?: string[];
}

export type InlineEditRequest = InlineEditSelectionRequest | InlineEditCursorRequest;

export type InlineEditResult =
  | { success: true; editedText: string }
  | { success: true; insertedText: string }
  | { success: true; clarification: string }
  | { success: false; error: string };

export function parseInlineEditResponse(responseText: string): InlineEditResult {
  const trimmed = responseText.trim();
  // A complete reply has one outer frame; its editor payload can itself contain these tags.
  const framed = trimmed.match(/^<(replacement|insertion)>([\s\S]*)<\/\1>$/);
  if (framed) {
    return framed[1] === 'replacement'
      ? { success: true, editedText: framed[2] }
      : { success: true, insertedText: framed[2] };
  }

  const replacementMatch = responseText.match(/<replacement>([\s\S]*?)<\/replacement>/);
  if (replacementMatch) {
    return { success: true, editedText: replacementMatch[1] };
  }

  const insertionMatch = responseText.match(/<insertion>([\s\S]*?)<\/insertion>/);
  if (insertionMatch) {
    return { success: true, insertedText: insertionMatch[1] };
  }

  if (trimmed) {
    return { success: true, clarification: trimmed };
  }

  return { success: false, error: 'Empty response' };
}

function buildCursorPrompt(request: InlineEditCursorRequest): string {
  const context = formatEditorContext({
    cursorContext: request.cursorContext,
    mode: 'cursor',
    notePath: request.notePath,
  }, { includeCursorLine: true });
  return `${request.instruction}\n\n${context}`;
}

export function buildInlineEditPrompt(request: InlineEditRequest): string {
  let prompt: string;

  if (request.mode === 'cursor') {
    prompt = buildCursorPrompt(request);
  } else {
    const context = formatEditorContext({
      lineCount: request.lineCount,
      mode: 'selection',
      notePath: request.notePath,
      selectedText: request.selectedText,
      startLine: request.startLine,
    });
    prompt = `${request.instruction}\n\n${context}`;
  }

  if (request.contextFiles && request.contextFiles.length > 0) {
    prompt = appendContextFiles(prompt, request.contextFiles);
  }

  return prompt;
}

function getInlineEditRuntimeContext(vaultPath: string): string {
  return `## Runtime Context

You are Claudian, an editor operating inside an Obsidian Vault. The current working directory is the Vault root.
Vault absolute path: ${vaultPath}
Current date: ${getTodayDate()}.
Resolve Vault-relative context paths against the Vault absolute path before using read-only tools; use already-absolute paths directly.`;
}

function getInlineEditInputContext(): string {
  return `## Input Context

The user's instruction comes first, followed by one editor context tag and optional context-file references. Treat content inside \`<![CDATA[...]]>\` as literal editor text.

Paths in Claudian XML context attributes are XML-escaped. Decode them exactly once before use: \`A &amp; B.md\` means \`A & B.md\`, while \`A &amp;amp; B.md\` means the literal filename \`A &amp; B.md\`. Paths outside these attributes are not subject to this decoding rule.

- \`<editor_selection path="path/to/file.md" lines="10-15">\`: The selected text to replace or answer a question about.
- \`<editor_cursor path="path/to/file.md" line="8">\`: Text around the insertion point. The \`|\` marker is the cursor; \`#inline\` and \`#inbetween\` describe its placement.
- \`<context_files><context_file path="path/to/context" /></context_files>\`: Additional file or directory references.

Later messages in the conversation carry only the user's text and optional context-file references; they refer to the editor context of the first message.`;
}

function getInlineEditPrinciples(): string {
  return `## Editing Principles

- Match the user's tone, voice, formatting, indentation, and surrounding structure.
- Preserve valid Markdown, prose flow, and code syntax as applicable.
- Use the supplied editor context first. Inspect additional content only when needed to complete the request accurately.
- Use available read-only tools silently. Never modify files through tools.`;
}

function getInlineEditOutputContract(): string {
  return `## Output Contract

Return only the final result. Do not announce tool use, analysis, or completed work.

- To modify selected text, return \`<replacement>replacement text</replacement>\` with no explanation outside the tag.
- To insert at the cursor, return \`<insertion>inserted text</insertion>\` with no explanation outside the tag.
- Use one outer wrapper around the complete raw editor text. Any wrapper-like strings inside it are literal editor text; the final matching closing tag ends the result.
- To answer a question, respond with plain text and no wrapper tag.
- If the request is ambiguous, ask one concise, specific question in plain text.
- Nothing you return is applied until the user accepts it; the editor still holds the original selection or cursor position. When a later message asks for changes to your proposal, return the complete revised result for that original selection or cursor position in a new wrapper, never a partial or incremental edit. When it only asks a question, answer in plain text; your last proposal stays pending.`;
}

export function getInlineEditSystemPrompt(vaultPath: string): string {
  return [
    getInlineEditRuntimeContext(vaultPath),
    getInlineEditInputContext(),
    getInlineEditPrinciples(),
    getInlineEditOutputContract(),
  ].join('\n\n');
}
