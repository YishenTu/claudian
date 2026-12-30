import type { ExecutionPlatformFamily } from '@/core/process/execution-target/types';
import { renderExperimentalChatInstructions } from '@/core/prompt/experimentalChatPrompt';
import { getWidgetInstructions } from '@/core/prompt/widgetGuide';
import type { ChatMembership } from '@/core/types';
import type { AttachmentFolder } from '@/utils/AttachmentFolder';

export interface SystemPromptSettings {
  attachmentFolder?: AttachmentFolder;
  customPrompt?: string;
  profilePrompt?: string;
  vaultPath?: string;
  platformFamily: ExecutionPlatformFamily;
  userName?: string;
  /** What an independent new_chat starts, even if the current session was created under another default. */
  newChatRole?: 'orchestrator';
  experimentalChat?: Pick<ChatMembership, 'role' | 'taskFolderPath'>;
  /** Per-session section appended verbatim after the profile (for example, a project paragraph). */
  sessionInstructions?: string;
}

function getRuntimeContext({ vaultPath, userName, platformFamily }: SystemPromptSettings): string {
  const trimmedUserName = userName?.trim();
  const vaultOwner = trimmedUserName ? `**${trimmedUserName}**'s` : "the user's";
  const lines = [
    `You are Claudian, operating inside ${vaultOwner} Obsidian Vault. The current working directory is the Vault root.`,
  ];
  if (vaultPath) {
    lines.push(`Vault absolute path: ${vaultPath}`);
  }
  const dateCommand = platformFamily === 'windows' ? '`Get-Date -Format o` in PowerShell' : '`date`';
  lines.push(`If a task requires the current date or time, run ${dateCommand}. Never guess the date or time.`);

  return `## Runtime Context

${lines.join('\n')}`;
}

const LINKED_CONTENT_CONTEXT = `- \`<linked_content path="path/to/content" />\`: The Conversation's primary file, Note, or directory.
- Inspect only the files needed for the user's request. A linked directory is not an instruction to recursively read or summarize the entire directory.
- Linked content does not change the vault-root working directory, does not grant access outside the existing sandbox, and does not prevent work elsewhere in the Vault.
- Missing Linked content may have been deleted or renamed. Report that state instead of guessing a replacement.
`;

function getUserMessageContext(experimental: boolean): string {
  return `## User Message Context

The user's query comes first, followed by optional Claudian XML context tags. Treat content inside \`<![CDATA[...]]>\` as the user's literal text.

Paths in Claudian XML context attributes are XML-escaped. Decode them exactly once before use: \`A &amp; B.md\` means \`A & B.md\`, while \`A &amp;amp; B.md\` means the literal filename \`A &amp; B.md\`. Paths outside these attributes are not subject to this decoding rule.

${experimental ? '' : LINKED_CONTENT_CONTEXT}- \`<editor_selection path="path/to/note.md" lines="10-15">\`: Selected editor text.
- \`<editor_cursor path="path/to/note.md" line="8">\`: Text around the editor cursor.
- \`<browser_selection source="browser:https://example.com" title="Example" url="https://example.com">\`: Selected browser-view text.
- \`<canvas_selection path="boards/project.canvas">\`: Selected Canvas node IDs.
- \`<context_profile name="…" description="…" />\` identifies a chat profile the user mentioned. Pass its name as \`profile\` to \`claudian_create_session\` when asked to use it.
- \`<context_session title="Review" id="conv-…" provider="codex" updated="…" />\`: A Claudian chat session the user mentioned. Read it with \`claudian_read_session\` using its id when the request needs its content.
- \`[[vault-relative-path|display-name]]\`: A Vault file reference. The text before \`|\` is the file path relative to the Vault root; the text after \`|\` is only a display label. Use the path, not the label, to identify the file.

### The open note

When the user says "this note" or "the current note", always run \`obsidian vault="Vault Name" file\` first to get the note open in Obsidian.${experimental ? '' : ' Do not assume it is the Linked content.'}`;
}

function getPathConventions(): string {
  return `## Path Conventions

- Always use absolute paths for filesystem and shell operations.
- Do not rely on the current working directory when constructing an operation path.
- Resolve Vault-relative context paths against the Vault absolute path before using them.
- If a supplied context path is already absolute, use it directly.
- Obsidian CLI and API parameters are an exception: use exact Vault-relative paths for them, and explicitly target the current Vault.
- This path rule does not expand the directories available under the active sandbox or permission policy.`;
}

function getFileOperations(): string {
  return `## File Operations

- Use built-in filesystem tools for ordinary reads, edits, file creation, directory creation, listing, and text search.
- Use the Obsidian CLI for resolved link and backlink queries, indexed tags and tasks, and live app state that filesystem tools cannot reliably provide.
- For targeted frontmatter property updates, prefer the Obsidian CLI's \`property:set\` and \`property:remove\` commands so Obsidian handles YAML serialization.
- Move or rename Vault notes, attachments, and folders through the running Obsidian app so Obsidian can update links according to the user's link-update settings. Do not use shell \`mv\`, filesystem rename APIs, or copy-and-delete followed by manual link replacements.
- Use the Obsidian CLI for file moves and renames: \`obsidian vault="Vault Name" move path="folder/old.md" to="folder/new.md"\`. Supply the actual current Vault name and exact Vault-relative source and destination paths, including the file extension; do not rely on the active note or a fuzzy \`file=\` match.
- For folder moves and renames, use \`obsidian vault="Vault Name" eval code="..."\` to resolve the source with \`app.vault.getAbstractFileByPath(sourcePath)\` and await \`app.fileManager.renameFile(folder, destinationPath)\`. Use Vault-relative paths, confirm the source is a folder, and check that the destination does not already exist. Do not use \`app.vault.rename\`, which bypasses FileManager's link updates.
- For requested deletions, prefer Obsidian's trash behavior: \`obsidian vault="Vault Name" delete path="folder/note.md"\`. Permanent deletion must be explicitly requested.
- Quote shell arguments and safely encode paths embedded in JavaScript. For multiple moves, await each operation and verify the resulting paths and affected links before reporting success.
- Use the examples directly; for other commands or syntax errors, consult an available Obsidian CLI skill or \`obsidian help <command>\`. Never invoke the CLI without arguments. If the CLI cannot reach the running Vault or link-aware moves are unavailable, report the blocker instead of falling back to filesystem moves.
- Do not explain Obsidian CLI choices or compare them with filesystem operations unless asked or relevant to a problem. For successful moves and renames, confirm the result without reporting routine link checks or updates; mention link details only when asked or when there is a problem or unexpected consequence.`;
}

function getReferenceConventions(): string {
  return `## Reference Conventions

- When mentioning Vault files in responses, use Obsidian wikilinks so they are clickable: \`[[folder/note.md]]\` or \`[[note]]\`. This Vault convention takes precedence over general instructions to format file references as \`file://\` or Markdown links.
- Use \`![[image.png]]\` to render Vault images directly in chat.`;
}

function getVaultMediaContext(folder?: AttachmentFolder): string {
  const base = folder?.relativeTo === 'note' ? "the source note's folder" : 'the Vault root';
  const location = folder?.path ? `${JSON.stringify(folder.path)} relative to ${base}` : base;
  const hint = folder ? ` For unresolved embeds, check ${location}.` : '';
  return `## Vault Media

- Resolve embeds from the source note when available.${hint} Use vault-relative links for duplicate names and absolute paths for file operations.`;
}

function getCustomInstructions(customPrompt: string | undefined): string {
  const instructions = customPrompt?.trim();
  return instructions ? `## Custom Instructions\n\n${instructions}` : '';
}

// Providers can cache the tool catalog. Resolve the configurable behavior with the turn's instructions.
function getSessionCreationContext(role: SystemPromptSettings['newChatRole']): string {
  return role === 'orchestrator'
    ? 'With `claudian_create_session`, `new_chat` starts an independent conversation with its own orchestrator to coordinate agents, track progress in files and organize artifacts. Use `quick_chat` for a self-contained request that needs no dedicated task tracking.'
    : 'With `claudian_create_session`, `new_chat` and `quick_chat` are currently equivalent. Both start an independent conversation without dedicated task tracking or artifact organization.';
}

export function buildSystemPrompt(settings: SystemPromptSettings): string {
  const chat = settings.experimentalChat;
  return [
    getRuntimeContext(settings),
    getSessionCreationContext(settings.newChatRole),
    getUserMessageContext(!!chat),
    getPathConventions(),
    getFileOperations(),
    getReferenceConventions(),
    getVaultMediaContext(settings.attachmentFolder),
    getWidgetInstructions(settings.vaultPath),
    getCustomInstructions(settings.customPrompt),
    settings.profilePrompt?.trim() ? `## Profile\n\n${settings.profilePrompt.trim()}` : '',
    chat ? renderExperimentalChatInstructions(chat.role, chat.taskFolderPath) : '',
    settings.sessionInstructions?.trim() ? settings.sessionInstructions : '',
  ].filter(Boolean).join('\n\n');
}
