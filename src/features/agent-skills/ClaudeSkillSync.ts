import * as path from 'node:path';

import type { FolderLinkState, ManagedFolderEntry, VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import type { AgentSkillInput } from '@/features/agent-skills/AgentSkill';
import {
  AgentSkillCodecError,
  extraFrontmatterKeys,
  parseLenientAgentSkillMarkdown,
  serializeAgentSkillMarkdown,
} from '@/features/agent-skills/AgentSkillCodec';
import {
  AGENT_SKILLS_ROOT,
  AgentSkillRepository,
  CLAUDE_COMMANDS_ROOT,
  CLAUDE_SKILLS_ROOT,
} from '@/features/agent-skills/AgentSkillRepository';
import { ClaudeCommandRepository, commandNameFromPath, commandSkillName } from '@/features/agent-skills/ClaudeCommandRepository';
import { collectAgentSkillInputErrors } from '@/features/agent-skills/validateAgentSkill';
import { t } from '@/i18n/i18n';
import { contentDigest } from '@/utils/contentDigest';
import { errorMessage } from '@/utils/error';

const SKILL_FILENAME = 'SKILL.md';
const FRONTMATTER_START = /^\uFEFF?---\r?\n/;

/**
 * - `package`: a `.claude/skills/<name>` folder with `SKILL.md`; moves into `.agents/skills`.
 * - `command`: a `.claude/commands/**.md` file; becomes a new shared skill.
 * - `unreadable`: a `.claude/skills` package whose SKILL.md frontmatter cannot be parsed;
 *   it is trashed only when the user chooses to discard it.
 * - `link`: a per-skill link inside `.claude/skills`; only the link is removed.
 * - `leftover`: anything else inside `.claude/skills`, including folders whose SKILL.md is
 *   missing or has no frontmatter; moved to trash so the folder can become the link.
 */
export type SkillSyncItemKind = 'package' | 'command' | 'unreadable' | 'link' | 'leftover';

type RelativeLinkWarning = { code: 'link-change'; paths: string[] };

export type SkillSyncIssue =
  | RelativeLinkWarning
  | { code: 'already-shared' }
  | { code: 'unreadable'; message: string }
  | { code: 'dropped-frontmatter'; keys: string[] }
  | { code: 'claude-syntax'; matches: string[] }
  | { code: 'extra-files'; count: number };

export interface SkillSyncItem {
  /** Vault-relative source path; unique within a plan. */
  id: string;
  kind: SkillSyncItemKind;
  proposedName: string;
  description: string;
  instructions: string;
  fingerprint: string;
  issues: SkillSyncIssue[];
}

interface SharedPackage {
  path: string;
  type: 'folder' | 'link';
  review: { phase: 'listed' | 'checking' | 'unavailable' } | { phase: 'reviewed'; fingerprint: string };
}

interface InspectedEntry {
  fingerprint: string;
  markdown: string | undefined;
  extraFiles: number;
  outsideLinks: string[];
}

export type SkillSyncPlan = {
  items: SkillSyncItem[];
  /** All occupied names, with content revisions only for targets encountered in the preview. */
  shared: SharedPackage[];
} & (
  | { state: 'foreign-link' | 'broken-link'; linkTarget: string }
  | { state: 'linked' | 'missing' | 'folder' }
);

export type SkillSyncResolution =
  | { action: 'apply'; name?: string; description?: string; replaceExisting?: boolean; allowLinkChange?: boolean }
  | { action: 'skip' };

export type SkillSyncResolutions = ReadonlyMap<string, SkillSyncResolution>;

export type SkillSyncBlockingReason =
  | RelativeLinkWarning
  | { code: 'invalid'; field: 'name' | 'description' | 'instructions'; message: string }
  | { code: 'name-conflict'; with: 'shared' | 'item' | 'unavailable'; name: string }
  | { code: 'unreadable'; message: string };

export interface SkillSyncResult {
  linked: boolean;
  moved: string[];
  converted: string[];
  trashed: string[];
  unlinked: string[];
  failed: Array<{ id: string; message: string }>;
}

export class SkillSyncStaleError extends Error {
  constructor() {
    super(t('settings.skills.sync.changed'));
    this.name = 'SkillSyncStaleError';
  }
}

export class SkillSyncBlockedError extends Error {
  constructor(readonly blocking: ReadonlyMap<string, SkillSyncBlockingReason[]>) {
    super('Resolve every blocking item before syncing');
    this.name = 'SkillSyncBlockedError';
  }
}

const CLAUDE_SYNTAX_PATTERNS = [
  /\$ARGUMENTS\b/g,
  /\$\d+/g,
  /!`[^`\n]+`/g,
  /(?<=^|\s)@[\w.\-/]*[./][\w.\-/]*/gm,
];

function findClaudeSyntax(body: string): string[] {
  const matches = new Set<string>();
  for (const pattern of CLAUDE_SYNTAX_PATTERNS) {
    for (const match of body.matchAll(pattern)) matches.add(match[0]);
  }
  return [...matches];
}

function packageKey(entry: SharedPackage): string {
  return path.posix.basename(entry.path).toLowerCase();
}

function isMovable(item: SkillSyncItem): boolean {
  return (item.kind === 'package' || item.kind === 'command')
    && !item.issues.some(issue => issue.code === 'already-shared');
}

/**
 * Unifies Claude's vault skills with the shared `.agents/skills` folder and
 * replaces `.claude/skills` with a folder link. The link state is always read
 * from disk because it is per device.
 */
export class ClaudeSkillSync {
  private readonly sharedSkills: AgentSkillRepository;
  private readonly commands: ClaudeCommandRepository;

  constructor(private readonly files: VaultFileAdapter) {
    this.sharedSkills = new AgentSkillRepository(files);
    this.commands = new ClaudeCommandRepository(files);
  }

  readState(): Promise<FolderLinkState> {
    return this.files.inspectFolderLink(CLAUDE_SKILLS_ROOT, AGENT_SKILLS_ROOT);
  }

  async plan(): Promise<SkillSyncPlan> {
    const state = await this.readState();
    if (state === 'other') throw new Error(`${CLAUDE_SKILLS_ROOT} is a file; move it away before syncing`);
    if (state === 'linked') return { state, items: [], shared: [] };
    if (state === 'foreign-link' || state === 'broken-link') {
      return { state, items: [], shared: [], linkTarget: await this.files.readManagedLink(CLAUDE_SKILLS_ROOT) };
    }
    const items = [
      ...state === 'folder' ? await this.#planClaudeSkills() : [],
      ...await this.#planCommands(),
    ];
    const targets = new Set<string>();
    for (const item of items.filter(isMovable)) {
      targets.add(item.proposedName.toLowerCase());
      if (item.kind === 'package') targets.add(path.posix.basename(item.id).toLowerCase());
    }
    const shared = targets.size ? await this.#sharedPackages() : [];
    for (const entry of shared) {
      if (targets.has(packageKey(entry))) await this.#review(entry);
    }
    for (const item of items) {
      // Equal link text can point to different resources under the two skill roots.
      if (item.kind !== 'package' || item.issues.some(issue => issue.code === 'link-change')) continue;
      const target = `${AGENT_SKILLS_ROOT}/${path.posix.basename(item.id)}`;
      if (shared.some(entry => entry.path === target && entry.review.phase === 'reviewed'
        && entry.review.fingerprint === item.fingerprint)) {
        item.issues.push({ code: 'already-shared' });
      }
    }
    return { state, items, shared };
  }

  /** Edited names can introduce a conflict. Capture the target once, before allowing replacement. */
  reviewTarget(plan: SkillSyncPlan, name: string): Promise<void> | undefined {
    const key = name.toLowerCase();
    const pending = plan.shared.filter(entry => packageKey(entry) === key && entry.review.phase === 'listed');
    if (pending.length) return Promise.all(pending.map(entry => this.#review(entry))).then(() => undefined);
  }

  async #review(entry: SharedPackage): Promise<void> {
    entry.review = { phase: 'checking' };
    try {
      const { fingerprint } = await this.#inspect(entry);
      entry.review = { phase: 'reviewed', fingerprint };
    } catch {
      // Keep the name occupied. A failed read never authorizes replacement or duplicate disposal.
      entry.review = { phase: 'unavailable' };
    }
  }

  /** Items that still need a user decision before `execute` may run. */
  getBlockingReasons(
    plan: SkillSyncPlan,
    resolutions: SkillSyncResolutions,
  ): Map<string, SkillSyncBlockingReason[]> {
    const blocking = new Map<string, SkillSyncBlockingReason[]>();
    const add = (id: string, reason: SkillSyncBlockingReason): void => {
      blocking.set(id, [...blocking.get(id) ?? [], reason]);
    };
    const shared = new Map<string, SharedPackage[]>();
    for (const entry of plan.shared) {
      const key = packageKey(entry);
      shared.set(key, [...shared.get(key) ?? [], entry]);
    }
    const claimed = new Map<string, string[]>();

    for (const item of plan.items) {
      const resolution = resolutions.get(item.id);
      if (resolution?.action === 'skip') continue;
      const unreadable = item.issues.find(issue => issue.code === 'unreadable');
      if (unreadable) {
        add(item.id, { code: 'unreadable', message: unreadable.message });
        continue;
      }
      if (!isMovable(item)) continue;
      const links = item.issues.find(issue => issue.code === 'link-change');
      if (links && !resolution?.allowLinkChange) add(item.id, links);
      const input = this.#resolveInput(item, resolution);
      for (const error of collectAgentSkillInputErrors(input)) {
        add(item.id, { code: 'invalid', field: error.field, message: error.message });
      }
      const key = input.name.toLowerCase();
      const matches = shared.get(key);
      if (matches?.some(entry => entry.review.phase === 'unavailable')) {
        add(item.id, { code: 'name-conflict', with: 'unavailable', name: input.name });
      } else if (matches && (!resolution?.replaceExisting || matches.some(entry => entry.review.phase !== 'reviewed'))) {
        add(item.id, { code: 'name-conflict', with: 'shared', name: input.name });
      }
      claimed.set(key, [...claimed.get(key) ?? [], item.id]);
    }
    for (const [name, ids] of claimed) {
      if (ids.length < 2) continue;
      for (const id of ids) add(id, { code: 'name-conflict', with: 'item', name });
    }
    return blocking;
  }

  async execute(plan: SkillSyncPlan, resolutions: SkillSyncResolutions): Promise<SkillSyncResult> {
    const result: SkillSyncResult = {
      linked: false, moved: [], converted: [], trashed: [], unlinked: [], failed: [],
    };
    const state = await this.readState();
    if (state !== plan.state) throw new SkillSyncStaleError();

    if (state === 'linked') return { ...result, linked: true };
    if (plan.state === 'foreign-link' || plan.state === 'broken-link') {
      if (await this.files.readManagedLink(CLAUDE_SKILLS_ROOT) !== plan.linkTarget) throw new SkillSyncStaleError();
      await this.files.removeFolderLink(CLAUDE_SKILLS_ROOT);
      await this.#link();
      return { ...result, linked: true };
    }
    const blocking = this.getBlockingReasons(plan, resolutions);
    if (blocking.size > 0) throw new SkillSyncBlockedError(blocking);

    for (const item of plan.items) {
      try {
        await this.#executeItem(item, resolutions.get(item.id), plan.shared, result);
      } catch (error) {
        result.failed.push({ id: item.id, message: errorMessage(error) });
      }
    }
    try {
      await this.#removeEmptyCommandsRoot();
    } catch (error) {
      result.failed.push({ id: CLAUDE_COMMANDS_ROOT, message: errorMessage(error) });
    }
    if (result.failed.length > 0) return result;

    if (state === 'folder') {
      if ((await this.files.listManagedFolderEntries(CLAUDE_SKILLS_ROOT)).length > 0) {
        result.failed.push({ id: CLAUDE_SKILLS_ROOT, message: `${CLAUDE_SKILLS_ROOT} is not empty` });
        return result;
      }
      await this.files.removeManagedFolderIfEmpty(CLAUDE_SKILLS_ROOT);
    }
    await this.#link();
    return { ...result, linked: true };
  }

  async #executeItem(
    item: SkillSyncItem,
    resolution: SkillSyncResolution | undefined,
    shared: SharedPackage[],
    result: SkillSyncResult,
  ): Promise<void> {
    if (item.kind === 'command' && resolution?.action === 'skip') return;
    if (!isMovable(item) || resolution?.action === 'skip') {
      // A copy discarded without asking must still match the shared package.
      if (item.issues.some(issue => issue.code === 'already-shared')) {
        await this.#checkedMatches(path.posix.basename(item.id), shared);
      }
      await this.#checkSource(item);
      if (item.kind === 'link') {
        await this.files.removeFolderLink(item.id);
        result.unlinked.push(item.id);
      } else {
        await this.files.trash(item.id);
        result.trashed.push(item.id);
      }
      return;
    }

    const input = this.#resolveInput(item, resolution);
    const matches = await this.#checkedMatches(input.name, shared);
    // getBlockingReasons has already required replacement approval for every reviewed match.
    await this.files.ensureManagedFolder(AGENT_SKILLS_ROOT);
    await this.#replace(input.name, matches, result, async () => {
      await this.#checkSource(item);
      await this.#install(item, input, result);
    });
  }

  async #checkSource(item: SkillSyncItem): Promise<void> {
    if (item.kind === 'command') {
      await this.commands.assertRevision(commandNameFromPath(item.id), item.fingerprint);
      return;
    }
    const entries = await this.files.listManagedFolderEntries(CLAUDE_SKILLS_ROOT);
    const source = entries.find(entry => entry.path === item.id);
    if (!source || (await this.#inspect(source)).fingerprint !== item.fingerprint) throw new SkillSyncStaleError();
  }

  async #install(item: SkillSyncItem, input: AgentSkillInput, result: SkillSyncResult): Promise<void> {
    if (item.kind === 'package') {
      const target = `${AGENT_SKILLS_ROOT}/${input.name}`;
      const targetFile = `${target}/${SKILL_FILENAME}`;
      await this.files.relocateManagedPackage(item.id, target);
      try {
        await this.files.writeManagedFile(targetFile, serializeAgentSkillMarkdown({}, input));
      } catch (error) {
        // Managed writes are atomic, so SKILL.md still holds the original content.
        // Put the package back so a re-run sees the same item.
        try {
          await this.files.relocateManagedPackage(target, item.id);
        } catch (rollbackError) {
          throw new Error(
            `${errorMessage(error)}; could not move the package back: ${errorMessage(rollbackError)}`,
            { cause: rollbackError },
          );
        }
        throw error;
      }
      result.moved.push(item.id);
      return;
    }

    // Trashing the command re-checks its revision and removes emptied subfolders.
    const commandName = commandNameFromPath(item.id);
    const created = await this.sharedSkills.create(input);
    try {
      await this.commands.trash(commandName, item.fingerprint);
    } catch (error) {
      try {
        await this.sharedSkills.trash(created.name, created.revision);
      } catch (rollbackError) {
        throw new Error(
          `${errorMessage(error)}; the new skill "${created.name}" could not be removed: ${errorMessage(rollbackError)}`,
          { cause: rollbackError },
        );
      }
      throw error;
    }
    result.converted.push(item.id);
  }

  #resolveInput(item: SkillSyncItem, resolution: SkillSyncResolution | undefined): AgentSkillInput {
    const apply = resolution?.action === 'apply' ? resolution : undefined;
    return {
      name: (apply?.name ?? item.proposedName).trim(),
      description: (apply?.description ?? item.description).trim(),
      instructions: item.instructions,
    };
  }

  /** Keep the old entries on the same vault volume, outside both discovery roots, until installation commits. */
  async #replace(name: string, matches: SharedPackage[], result: SkillSyncResult, install: () => Promise<void>): Promise<void> {
    if (!matches.length) return install();
    const staging = `.agents/.skill-sync-${name}`;
    await this.files.createManagedFolderExclusive(staging);
    const staged: Array<SharedPackage & { backup: string }> = [];
    try {
      for (const entry of matches) {
        const backup = `${staging}/${path.posix.basename(entry.path)}`;
        await this.files.relocateManagedPackage(entry.path, backup, entry.type);
        staged.push({ ...entry, backup });
      }
      await install();
    } catch (error) {
      const failures: string[] = [];
      for (const { backup, path: original, type } of staged) {
        try {
          await this.files.relocateManagedPackage(backup, original, type);
        } catch (restoreError) {
          failures.push(t('settings.skills.sync.restoreFailed', { backup, original, error: errorMessage(restoreError) }));
        }
      }
      if (failures.length) throw new Error([errorMessage(error), ...failures].join(' '), { cause: error });
      await this.files.removeManagedFolderIfEmpty(staging);
      throw error;
    }

    // The incoming package is now installed. A cleanup failure leaves its backup for manual recovery.
    for (const { backup, path: original, type } of staged) {
      if (type === 'link') {
        await this.files.removeFolderLink(backup);
        result.unlinked.push(original);
      } else {
        await this.files.trash(backup);
        result.trashed.push(original);
      }
    }
    await this.files.removeManagedFolderIfEmpty(staging);
  }

  /** Match the exact set of case-insensitive conflicts, including names changed only by case. */
  async #checkedMatches(name: string, shared: SharedPackage[]): Promise<SharedPackage[]> {
    const key = name.toLowerCase();
    const reviewed = shared.filter(entry => packageKey(entry) === key);
    const matches = await this.#sharedPackages(key);
    if (matches.length !== reviewed.length) throw new SkillSyncStaleError();
    for (const [index, entry] of matches.entries()) {
      const { path, review } = reviewed[index];
      if (entry.path !== path || review.phase !== 'reviewed'
        || (await this.#inspect(entry)).fingerprint !== review.fingerprint) throw new SkillSyncStaleError();
    }
    return matches;
  }

  async #link(): Promise<void> {
    await this.files.ensureManagedFolder(AGENT_SKILLS_ROOT);
    await this.files.createFolderLink(CLAUDE_SKILLS_ROOT, AGENT_SKILLS_ROOT);
  }

  async #sharedPackages(key?: string): Promise<SharedPackage[]> {
    const exists = await this.files.verifyManagedPath(AGENT_SKILLS_ROOT, {
      expectedType: 'folder',
      allowMissing: true,
    });
    if (!exists) return [];
    const entries = await this.files.listManagedFolderEntries(AGENT_SKILLS_ROOT);
    const packages: SharedPackage[] = [];
    for (const entry of entries) {
      if (key !== undefined && path.posix.basename(entry.path).toLowerCase() !== key) continue;
      const { type } = entry;
      // Directory links claim a name. Read only the link for the revision, never the linked files.
      if (type !== 'folder' && !(type === 'link' && await this.files.isManagedDirectory(entry.path))) continue;
      packages.push({ path: entry.path, type, review: { phase: 'listed' } });
    }
    return packages.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Hash relative paths, entry kinds and original bytes. Parse the same bytes the preview approves. */
  async #inspect(root: ManagedFolderEntry): Promise<InspectedEntry> {
    const parts: string[][] = [];
    let skillPath = `${root.path}/${SKILL_FILENAME}`;
    let markdown: string | undefined;
    let extraFiles = 0;
    const outsideLinks: string[] = [];
    const visit = async (entry: ManagedFolderEntry): Promise<void> => {
      const relative = entry.path.slice(root.path.length + 1);
      const part = [relative, entry.type];
      parts.push(part);
      if (entry.type === 'folder') {
        const children = await this.files.listManagedFolderEntries(entry.path);
        if (entry === root && !children.some(child => child.path === skillPath)) {
          const variant = children.find(child => child.type === 'file' && child.path.toLowerCase() === skillPath.toLowerCase());
          if (variant && await this.files.verifyManagedPath(skillPath, { expectedType: 'file', allowMissing: true })) {
            skillPath = variant.path;
          }
        }
        for (const child of children) await visit(child);
      } else if (entry.type === 'link') {
        const target = await this.files.readManagedLink(entry.path);
        part.push(target);
        // Resolve only the path components. Never follow a link while reviewing a package.
        if (relative && !path.isAbsolute(target)) {
          const destination = path.join(path.dirname(relative), target);
          if (destination === '..' || destination.startsWith(`..${path.sep}`)) outsideLinks.push(relative);
        }
        extraFiles++;
      } else if (entry.type === 'file') {
        const bytes = Buffer.from(await this.files.readManagedBinary(entry.path));
        part.push(contentDigest(bytes));
        if (entry.path === skillPath) markdown = bytes.toString('utf8');
        else extraFiles++;
      }
    };
    await visit(root);
    parts.sort(([a], [b]) => a.localeCompare(b));
    return { fingerprint: contentDigest(JSON.stringify(parts)), markdown, extraFiles, outsideLinks };
  }

  async #planClaudeSkills(): Promise<SkillSyncItem[]> {
    // Entries are read without following links, so a dangling per-skill link is planned, not fatal.
    const entries = (await this.files.listManagedFolderEntries(CLAUDE_SKILLS_ROOT))
      .sort((left, right) => left.path.localeCompare(right.path));
    const items: SkillSyncItem[] = [];
    for (const entry of entries) {
      const name = path.posix.basename(entry.path);
      const inspected = await this.#inspect(entry);
      if (entry.type === 'link') {
        const state = await this.files.inspectFolderLink(entry.path, `${AGENT_SKILLS_ROOT}/${name}`);
        items.push(this.#simpleItem(entry.path, 'link', state === 'linked' ? name : '', inspected.fingerprint));
        continue;
      }
      const skill = this.#planPackage(entry.path, name, inspected);
      items.push(skill ?? this.#simpleItem(entry.path, 'leftover', '', inspected.fingerprint));
    }
    return items;
  }

  /** Returns null when SKILL.md has no frontmatter, so the folder is not a skill. */
  #planPackage(directory: string, directoryName: string, inspected: InspectedEntry): SkillSyncItem | null {
    const { markdown: raw, fingerprint, extraFiles } = inspected;
    if (raw === undefined) return null;
    let parsed;
    try {
      parsed = parseLenientAgentSkillMarkdown(raw, directoryName);
    } catch (error) {
      if (!(error instanceof AgentSkillCodecError)) throw error;
      if (!FRONTMATTER_START.test(raw)) return null;
      // Frontmatter the user meant to write but YAML rejects: never trash it without asking.
      return {
        ...this.#simpleItem(directory, 'unreadable', directoryName, fingerprint),
        issues: [{ code: 'unreadable', message: error.message }],
      };
    }
    const frontmatterName = typeof parsed.frontmatter.name === 'string' ? parsed.frontmatter.name.trim() : '';
    const item: SkillSyncItem = {
      id: directory,
      kind: 'package',
      proposedName: frontmatterName || directoryName,
      description: parsed.description,
      instructions: parsed.instructions,
      fingerprint,
      issues: [],
    };
    this.#addContentIssues(item, parsed.frontmatter);

    if (inspected.outsideLinks.length) item.issues.push({ code: 'link-change', paths: inspected.outsideLinks });
    if (extraFiles > 0) item.issues.push({ code: 'extra-files', count: extraFiles });
    return item;
  }

  async #planCommands(): Promise<SkillSyncItem[]> {
    const { commands } = await this.commands.list();
    return commands.map(command => {
      const item: SkillSyncItem = {
        id: command.filePath,
        kind: 'command',
        proposedName: commandSkillName(command.name),
        description: command.description,
        instructions: command.instructions,
        fingerprint: command.revision,
        issues: [],
      };
      this.#addContentIssues(item, command.frontmatter);
      return item;
    });
  }

  #addContentIssues(item: SkillSyncItem, frontmatter: Record<string, unknown>): void {
    const dropped = extraFrontmatterKeys(frontmatter);
    if (dropped.length > 0) item.issues.push({ code: 'dropped-frontmatter', keys: dropped });
    const syntax = findClaudeSyntax(item.instructions);
    if (syntax.length > 0) item.issues.push({ code: 'claude-syntax', matches: syntax });
  }

  #simpleItem(id: string, kind: 'unreadable' | 'link' | 'leftover', proposedName: string, fingerprint: string): SkillSyncItem {
    return { id, kind, proposedName, description: '', instructions: '', fingerprint, issues: [] };
  }

  async #removeEmptyCommandsRoot(): Promise<void> {
    const exists = await this.files.verifyManagedPath(CLAUDE_COMMANDS_ROOT, {
      expectedType: 'folder',
      allowMissing: true,
    });
    if (exists && (await this.files.listManagedFolderEntries(CLAUDE_COMMANDS_ROOT)).length === 0) {
      await this.files.removeManagedFolderIfEmpty(CLAUDE_COMMANDS_ROOT);
    }
  }
}
