import { Menu, Notice, setIcon } from 'obsidian';

import type { ConversationMeta, ProjectRecord } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionGroup } from '@/features/chat/conversation/ConversationLifecycle';
import {
  createProject,
  deleteProject,
  editProject,
  openProjectMemory,
} from '@/features/chat/projects/projectActions';
import { projectIconId } from '@/features/chat/projects/projectIcon';
import { projectsForPicker } from '@/features/chat/projects/projectOrder';
import { showMenuAt } from '@/features/chat/session-manager/sessionControls';
import type { SessionDropTarget } from '@/features/chat/session-manager/SessionDrag';
import type { SessionMultiSelection } from '@/features/chat/session-manager/SessionMultiSelection';
import {
  canShowAttention,
  type HistoryConversationStatus,
  isCompletedReview,
  type SessionStatusDisplay,
} from '@/features/chat/session-manager/SessionStatusPresentation';
import type { TabAttention } from '@/features/chat/state/types';
import { runSessionAction } from '@/features/chat/utils/runSessionAction';
import { countForm, t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { confirmDelete } from '@/shared/modals/ConfirmModal';

/**
 * Surface flags and callbacks that decide which session actions are offered. `active` manages
 * live sessions (pin/archive), `archived` manages archived ones (restore/delete), and no mode
 * keeps the compact history's rename/delete.
 */
export interface SessionActionOptions {
  sessionActionMode?: 'active' | 'archived';
  showOpenStateActions?: boolean;
  showInlinePinAction?: boolean;
  onSelectConversation: (id: string) => Promise<void>;
  onOpenConversationInNewTab?: (id: string, activate?: boolean) => Promise<void>;
  onAssignConversationToDevice?: (id: string) => Promise<void>;
  onSetLinkedContentPinned?: (contentPath: string, isPinned: boolean) => Promise<void>;
  onRerender: () => void;
}

export type SessionRowActionKind =
  | 'open-in-new-tab'
  | 'open-in-background-tab'
  | 'switch-to-open'
  | 'open-parent'
  | 'assign-device'
  | 'pin'
  | 'unpin'
  | 'mark-unread'
  | 'mark-read'
  | 'rename'
  | 'copy-session-id'
  | 'move-to-project'
  | 'remove-from-project'
  | 'archive'
  | 'restore'
  | 'delete';

export interface SessionRowAction {
  kind: SessionRowActionKind;
  /** Offered but unavailable, such as archiving a running session. */
  disabled: boolean;
}

/** Inline buttons sit on the row; the menu is its context menu. */
export type SessionRowActionSurface = 'inline' | 'menu';

export interface SessionRowActionInput {
  conversation: ConversationMeta;
  status: Pick<HistoryConversationStatus, 'openState' | 'isRunning'>;
  /** Attention the row presents; null when its surface hides attention. */
  attention: TabAttention | null;
  /** The surface presents attention, so the user can change its unread state. */
  tracksAttention?: boolean;
  /** The session's live project; a stale `projectId` resolves to none. */
  project?: ProjectRecord | null;
  /** The active session that started this one, if it still exists. */
  parentId?: string | null;
}

/** A rendered row; its surface decides where the rename editor appears. */
export interface SessionRow extends SessionRowActionInput {
  beginRename: () => void;
  /** Sessions folded under this row, which archive and restore with it. */
  folded?: readonly { readonly id: string; readonly isRunning: boolean }[];
}

const ROW_ACTION_TITLES: Readonly<Record<SessionRowActionKind, TranslationKey>> = {
  'open-in-new-tab': 'chat.sessions.menu.openInNewTab',
  'open-in-background-tab': 'chat.sessions.menu.openInBackgroundTab',
  'switch-to-open': 'chat.sessions.menu.switchToOpen',
  'open-parent': 'chat.lineage.openParent',
  'assign-device': 'chat.sessions.menu.assignDevice',
  pin: 'chat.sessions.menu.pin',
  unpin: 'chat.sessions.menu.unpin',
  'mark-unread': 'chat.sessions.menu.markUnread',
  'mark-read': 'chat.sessions.menu.markRead',
  rename: 'chat.sessions.menu.rename',
  'copy-session-id': 'chat.sessions.menu.copyId',
  'move-to-project': 'chat.projects.menu.moveTo',
  'remove-from-project': 'chat.projects.menu.removeFrom',
  archive: 'chat.sessions.menu.archive',
  restore: 'chat.sessions.menu.restore',
  delete: 'common.delete',
};

/** Lucide ids shared by row buttons and menu items, so an action looks the same on both surfaces. */
const ROW_ACTION_ICONS: Readonly<Record<SessionRowActionKind, string>> = {
  'open-in-new-tab': 'square-plus',
  'open-in-background-tab': 'app-window',
  'switch-to-open': 'arrow-right-left',
  'open-parent': 'corner-left-up',
  'assign-device': 'monitor-down',
  pin: 'pin',
  unpin: 'pin-off',
  'mark-unread': 'mail',
  'mark-read': 'mail-open',
  rename: 'pencil',
  'copy-session-id': 'copy',
  'move-to-project': 'folder-input',
  'remove-from-project': 'folder-minus',
  archive: 'archive',
  restore: 'undo-2',
  delete: 'trash-2',
};

/** Row button classes for the kinds that render inline. */
const INLINE_BUTTON_CLASSES: Readonly<Partial<Record<SessionRowActionKind, string>>> = {
  'open-in-new-tab': 'claudian-open-new-tab-btn',
  'assign-device': 'claudian-assign-device-btn',
  pin: 'claudian-pin-btn',
  unpin: 'claudian-pin-btn',
  rename: '',
  archive: 'claudian-archive-btn',
  restore: 'claudian-restore-btn',
  delete: 'claudian-delete-btn',
};

type SynchronousRowActionKind = 'rename' | 'mark-unread' | 'mark-read' | 'move-to-project';

const ROW_ACTION_FAILURES: Readonly<Record<Exclude<SessionRowActionKind, SynchronousRowActionKind>, TranslationKey>> = {
  'open-in-new-tab': 'chat.sessions.loadFailed',
  'open-in-background-tab': 'chat.sessions.loadFailed',
  'switch-to-open': 'chat.sessions.loadFailed',
  'open-parent': 'chat.sessions.loadFailed',
  'copy-session-id': 'chat.sessions.errors.copyId',
  'assign-device': 'chat.sessions.errors.assignDevice',
  pin: 'chat.sessions.errors.pin',
  unpin: 'chat.sessions.errors.unpin',
  'remove-from-project': 'chat.projects.errors.remove',
  archive: 'chat.sessions.errors.archive',
  restore: 'chat.sessions.errors.restore',
  delete: 'chat.sessions.errors.delete',
};

function action(kind: SessionRowActionKind, disabled = false): SessionRowAction {
  return { kind, disabled };
}

/** The folded sessions archiving (idle ones) or restoring (all) a row also moves. */
function foldedIdsFor(row: Pick<SessionRow, 'folded'>, isArchiving: boolean): string[] {
  return (row.folded ?? [])
    .filter(child => !isArchiving || !child.isRunning)
    .map(child => child.id);
}

/** Names what an action moves besides its own row, so archiving a collapsed parent is never silent. */
function rowActionTitle(kind: SessionRowActionKind, row: Pick<SessionRow, 'folded'>): string {
  const count = kind === 'archive' || kind === 'restore' ? foldedIdsFor(row, kind === 'archive').length : 0;
  if (count === 0) return t(ROW_ACTION_TITLES[kind]);
  return countText(kind === 'archive' ? 'archiveFolded' : 'restoreFolded', count);
}

/** Only the unread dot or no badge can be toggled; every other badge keeps its own state. */
function readStateAction(input: SessionRowActionInput): SessionRowAction | null {
  if (!input.tracksAttention) return null;
  if (isCompletedReview(input.attention ?? undefined)) return action('mark-read');
  if (input.attention === null && !input.status.isRunning) return action('mark-unread');
  return null;
}

/** The single policy for which actions a session row offers on each surface. */
export function resolveRowActions(
  surface: SessionRowActionSurface,
  input: SessionRowActionInput,
  options: SessionActionOptions,
): SessionRowAction[] {
  const { conversation, status } = input;
  const mode = options.sessionActionMode;
  const pinAction = action(conversation.isPinned === true ? 'unpin' : 'pin');
  // A running session cannot be archived; bulk actions skip it instead.
  const archiveAction = action('archive', status.isRunning);
  const actions: SessionRowAction[] = [];

  if (surface === 'inline') {
    if (status.openState === 'closed' && options.onOpenConversationInNewTab) {
      actions.push(action('open-in-new-tab'));
    }
    if (conversation.isLegacySession && options.onAssignConversationToDevice) {
      actions.push(action('assign-device'));
    }
    if (mode === 'active') {
      // Rows waiting on the user or showing an error present only their badge.
      if (input.attention === null || isCompletedReview(input.attention)) {
        if (options.showInlinePinAction !== false) actions.push(pinAction);
        actions.push(archiveAction);
      }
    } else if (mode === 'archived') {
      actions.push(action('restore'), action('delete'));
    } else {
      actions.push(action('rename'), action('delete'));
    }
    return actions;
  }

  if (options.showOpenStateActions !== false && status.openState !== 'current') {
    if (status.openState === 'closed' && options.onOpenConversationInNewTab) {
      actions.push(action('open-in-new-tab'), action('open-in-background-tab'));
    } else if (status.openState === 'open') {
      actions.push(action('switch-to-open'));
    }
  }
  if (input.parentId && mode === 'active') actions.push(action('open-parent'));
  if (mode === 'archived') {
    actions.push(action('restore'), action('delete'));
    return actions;
  }
  if (mode === 'active') {
    actions.push(pinAction);
    const readAction = readStateAction(input);
    if (readAction) actions.push(readAction);
  }
  // The ID lets the user point an agent's claudian_send_message at this session.
  actions.push(action('rename'), action('copy-session-id'));
  if (mode === 'active') {
    actions.push(action('move-to-project'));
    if (input.project) actions.push(action('remove-from-project'));
  }
  actions.push(mode === 'active' ? archiveAction : action('delete'));
  return actions;
}

/** Multi-selection exists only where a bulk action can act on it. */
export function canMultiSelect(options: SessionActionOptions): boolean {
  return options.sessionActionMode === 'archived' || options.sessionActionMode === 'active';
}

/** A session group's sessions, and what groups them: a date range, Linked content or a task. */
export interface SessionGroupActionTarget {
  conversations: readonly ConversationMeta[];
  group:
    | { kind: 'recency' }
    | { kind: 'linked-content'; pin?: { path: string; isPinned: boolean } }
    | Extract<SessionGroup, { kind: 'task' }>;
}

export interface SessionActionsDeps {
  plugin: Pick<ChatFeatureHost, 'app' | 'getConversationList' | 'conversationLifecycle' | 'sessionRuntimes' | 'projects'>;
  selection: SessionMultiSelection;
}

type SessionCountText = 'pin' | 'unpin' | 'archive' | 'restore' | 'delete' | 'confirmDelete' | 'archiveFolded' | 'restoreFolded';

function countText(kind: SessionCountText, count: number): string {
  return t(`chat.sessions.count.${kind}.${countForm(count)}`, { count });
}

/** Offers and runs session actions for rows, multi-selections, and groups. */
export class SessionActions {
  constructor(private readonly deps: SessionActionsDeps) {}

  renderRowButtons(
    actionsEl: HTMLElement,
    row: SessionRow,
    options: SessionActionOptions,
  ): void {
    for (const rowAction of resolveRowActions('inline', row, options)) {
      const cls = INLINE_BUTTON_CLASSES[rowAction.kind];
      if (cls === undefined) continue;
      const button = actionsEl.createEl('button', {
        cls: ['claudian-action-btn', cls].filter(Boolean).join(' '),
        attr: { type: 'button' },
      });
      setIcon(button, ROW_ACTION_ICONS[rowAction.kind]);
      button.setAttribute(
        'aria-label',
        rowAction.kind === 'archive' && rowAction.disabled
          ? t('chat.sessions.menu.cannotArchiveRunning')
          : rowActionTitle(rowAction.kind, row),
      );
      if (rowAction.disabled) {
        button.setAttribute('disabled', '');
        continue;
      }
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this.#runRowAction(rowAction.kind, row, options, button, event);
      });
    }
  }

  /** `anchorEl` is the row the menu opened on; follow-up menus open beside it. */
  rowMenu(row: SessionRow, options: SessionActionOptions & SessionStatusDisplay, anchorEl: HTMLElement): Menu {
    const menu = new Menu().setUseNativeMenu(false);
    const tracksAttention = canShowAttention(options);
    const project = this.deps.plugin.projects.get(row.conversation.projectId);
    // Archived sessions are not opened; the archive offers only restore and delete.
    const parentId = row.conversation.origin?.conversationId;
    const parent = parentId
      ? this.deps.plugin.getConversationList().find(candidate => candidate.id === parentId && !candidate.isArchived)
      : undefined;
    for (const rowAction of resolveRowActions('menu', { ...row, tracksAttention, project, parentId: parent?.id }, options)) {
      menu.addItem((menuItem) => {
        menuItem
          .setTitle(rowActionTitle(rowAction.kind, row))
          .setIcon(ROW_ACTION_ICONS[rowAction.kind]);
        if (rowAction.disabled) {
          menuItem.setDisabled(true);
          return;
        }
        menuItem.onClick((event) => {
          this.#runRowAction(rowAction.kind, row, options, anchorEl, event);
        });
      });
    }
    return menu;
  }

  /** Bulk actions for the selected sessions of the current scope; running sessions are skipped. */
  selectionMenu(
    options: SessionActionOptions,
    isRunning: (conversation: ConversationMeta) => boolean,
    anchorEl: HTMLElement,
  ): Menu {
    const { selection } = this.deps;
    const lifecycle = this.deps.plugin.conversationLifecycle;
    const isArchivedView = options.sessionActionMode === 'archived';
    const selected = this.deps.plugin.getConversationList()
      .filter(conversation => (
        selection.has(conversation.id)
        && (conversation.isArchived === true) === isArchivedView
      ));
    const menu = new Menu().setUseNativeMenu(false);

    if (isArchivedView) {
      const ids = selected.map(conversation => conversation.id);
      menu.addItem(menuItem => menuItem
        .setTitle(countText('restore', ids.length))
        .setIcon(ROW_ACTION_ICONS.restore)
        .onClick(() => {
          selection.clear();
          runSessionAction(() => lifecycle.restore(ids), t('chat.sessions.errors.restoreMany'));
        }));
      menu.addItem(menuItem => menuItem
        .setTitle(countText('delete', ids.length))
        .setIcon(ROW_ACTION_ICONS.delete)
        .onClick(() => {
          selection.clear();
          runSessionAction(
            () => this.deleteSessions(ids, { confirm: true, fromArchive: true, rerender: options.onRerender }),
            t('chat.sessions.errors.deleteMany'),
          );
        }));
      return menu;
    }

    if (options.sessionActionMode === 'active') {
      const unpinnedIds = selected
        .filter(conversation => !conversation.isPinned)
        .map(conversation => conversation.id);
      const isPinning = unpinnedIds.length > 0;
      const pinIds = isPinning ? unpinnedIds : selected.map(conversation => conversation.id);
      menu.addItem(menuItem => menuItem
        .setTitle(countText(isPinning ? 'pin' : 'unpin', pinIds.length))
        .setIcon(ROW_ACTION_ICONS[isPinning ? 'pin' : 'unpin'])
        .onClick(() => {
          selection.clear();
          runSessionAction(
            () => lifecycle.setPinned(pinIds, isPinning),
            t(isPinning ? 'chat.sessions.errors.pinMany' : 'chat.sessions.errors.unpinMany'),
          );
        }));

      const { projects } = this.deps.plugin;
      const ids = selected.map(conversation => conversation.id);
      const projectIds = new Set(selected.map(conversation => projects.get(conversation.projectId)?.id ?? null));
      const sharedProjectId = projectIds.size === 1 ? [...projectIds][0] : null;
      menu.addItem(menuItem => menuItem
        .setTitle(t('chat.projects.menu.moveSelectionTo', { count: ids.length }))
        .setIcon(ROW_ACTION_ICONS['move-to-project'])
        .onClick((event) => {
          this.#showProjectPicker(ids, sharedProjectId, event, anchorEl);
        }));
      const memberIds = selected
        .filter(conversation => projects.get(conversation.projectId) !== null)
        .map(conversation => conversation.id);
      if (memberIds.length > 0) {
        menu.addItem(menuItem => menuItem
          .setTitle(t(
            memberIds.length === 1 ? 'chat.projects.menu.removeSelectionFrom' : 'chat.projects.menu.removeSelectionFromPlural',
            { count: memberIds.length },
          ))
          .setIcon(ROW_ACTION_ICONS['remove-from-project'])
          .onClick(() => {
            selection.clear();
            runSessionAction(
              () => lifecycle.setPlacement(memberIds, { projectId: null }),
              t('chat.projects.errors.remove'),
            );
          }));
      }
    }

    const archivableIds = selected
      .filter(conversation => !isRunning(conversation))
      .map(conversation => conversation.id);
    menu.addItem((menuItem) => {
      menuItem
        .setTitle(countText('archive', archivableIds.length))
        .setIcon(ROW_ACTION_ICONS.archive)
        .setDisabled(archivableIds.length === 0);
      if (archivableIds.length > 0 && options.sessionActionMode === 'active') {
        menuItem.onClick(() => {
          selection.clear();
          runSessionAction(
            () => lifecycle.archive(archivableIds),
            t('chat.sessions.errors.archiveMany'),
          );
        });
      }
    });
    return menu;
  }

  /**
   * Builds the group's action menu on demand, or returns null when the group offers none. Linked content may be
   * pinned; active groups archive their idle sessions; archived groups restore or permanently delete every session.
   */
  groupMenu(
    target: SessionGroupActionTarget,
    options: SessionActionOptions,
    isRunning: (conversation: ConversationMeta) => boolean,
  ): (() => Menu) | null {
    const { conversations, group } = target;
    const { conversationLifecycle } = this.deps.plugin;
    const { onSetLinkedContentPinned } = options;
    const isArchivedView = options.sessionActionMode === 'archived';
    const pin = group.kind === 'linked-content' && !isArchivedView ? group.pin : undefined;
    const canTogglePin = !!pin && !!onSetLinkedContentPinned;
    const canArchive = options.sessionActionMode === 'active';
    if (!canTogglePin && !canArchive && !isArchivedView) return null;

    return () => {
      const menu = new Menu().setUseNativeMenu(false);
      if (canTogglePin) {
        const { path, isPinned } = pin;
        menu.addItem(menuItem => menuItem
          .setTitle(t(isPinned ? 'chat.sessions.menu.unpinLinked' : 'chat.sessions.menu.pinLinked'))
          .setIcon(ROW_ACTION_ICONS[isPinned ? 'unpin' : 'pin'])
          .onClick(() => {
            runSessionAction(
              () => onSetLinkedContentPinned(path, !isPinned),
              t(isPinned ? 'chat.sessions.errors.unpinLinked' : 'chat.sessions.errors.pinLinked'),
            );
          }));
      }
      if (canArchive) {
        if (canTogglePin) menu.addSeparator();
        const archivableIds = conversations
          .filter(conversation => !isRunning(conversation))
          .map(conversation => conversation.id);
        menu.addItem(menuItem => {
          menuItem
            .setTitle(t('chat.sessions.menu.archiveAll'))
            .setIcon(ROW_ACTION_ICONS.archive)
            .setDisabled(archivableIds.length === 0);
          if (archivableIds.length === 0) return;
          menuItem.onClick(() => {
            runSessionAction(
              () => group.kind === 'task'
                ? conversationLifecycle.archiveTask(group.task)
                : conversationLifecycle.archive(archivableIds),
              t(group.kind === 'linked-content' ? 'chat.sessions.errors.archiveLinked' : 'chat.sessions.errors.archiveMany'),
            );
          });
        });
      }
      if (isArchivedView) {
        this.#addRestoreAndDeleteAll(menu, conversations, options, group.kind === 'task' ? group : undefined);
      }
      return menu;
    };
  }

  /**
   * A project's actions. An active project is archived whole, which waits for its members to stop running; an
   * archived one is restored with its members or deleted. In the archive an active project only stands for its archived
   * sessions.
   */
  projectMenu(
    project: ProjectRecord,
    conversations: readonly ConversationMeta[],
    isRunning: (conversation: ConversationMeta) => boolean,
    options: SessionActionOptions,
  ): Menu {
    const { plugin } = this.deps;
    const menu = new Menu().setUseNativeMenu(false);
    if (options.sessionActionMode === 'archived' && !project.isArchived) {
      this.#addRestoreAndDeleteAll(menu, conversations, options, { kind: 'project', projectId: project.id });
      return menu;
    }
    if (project.isArchived) {
      menu.addItem(menuItem => menuItem
        .setTitle(t('chat.projects.menu.restore'))
        .setIcon(ROW_ACTION_ICONS.restore)
        .onClick(() => {
          runSessionAction(
            () => plugin.conversationLifecycle.restoreProject(project.id),
            t('chat.projects.errors.restore'),
          );
        }));
      this.#addDeleteProject(menu, project);
      return menu;
    }
    menu.addItem(menuItem => menuItem
      .setTitle(project.isPinned ? t('chat.projects.menu.unpin') : t('chat.projects.menu.pin'))
      .setIcon(ROW_ACTION_ICONS[project.isPinned ? 'unpin' : 'pin'])
      .onClick(() => {
        runSessionAction(
          () => plugin.projects.setPinned(project.id, !project.isPinned),
          t('chat.projects.errors.pin'),
        );
      }));
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.projects.menu.edit'))
      .setIcon('pencil')
      .onClick(() => editProject(plugin, project)));
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.projects.menu.openMemory'))
      .setIcon('brain')
      .onClick(() => openProjectMemory(plugin, project)));
    menu.addSeparator();
    menu.addItem((menuItem) => {
      menuItem.setTitle(t('chat.projects.menu.archive')).setIcon(ROW_ACTION_ICONS.archive);
      if (conversations.some(isRunning)) {
        menuItem.setDisabled(true);
        return;
      }
      menuItem.onClick(() => {
        runSessionAction(
          () => plugin.conversationLifecycle.archiveProject(project.id),
          t('chat.projects.errors.archive'),
        );
      });
    });
    menu.addSeparator();
    this.#addDeleteProject(menu, project);
    return menu;
  }

  #addDeleteProject(menu: Menu, project: ProjectRecord): void {
    const { plugin } = this.deps;
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.projects.menu.delete'))
      .setIcon(ROW_ACTION_ICONS.delete)
      .setWarning(true)
      .onClick(() => {
        runSessionAction(() => deleteProject(plugin, project), t('chat.projects.errors.delete'));
      }));
  }

  /**
   * Places dragged sessions where they were dropped: Pinned pins and keeps the project; a project joins it and
   * unpins; the session list leaves any project and unpins. The conversation owner writes each change once and
   * leaves sessions already there alone.
   */
  placeSessions(conversationIds: readonly string[], target: SessionDropTarget): void {
    const { plugin, selection } = this.deps;
    selection.clear();
    if (target.kind === 'pinned') {
      runSessionAction(() => plugin.conversationLifecycle.setPinned(conversationIds, true), t('chat.sessions.errors.pinMany'));
      return;
    }
    const projectId = target.kind === 'project' ? target.projectId : null;
    runSessionAction(
      () => plugin.conversationLifecycle.setPlacement(conversationIds, { projectId, isPinned: false }),
      projectId ? t('chat.projects.errors.move') : t('chat.sessions.errors.moveMany'),
    );
  }

  /** Projects to move the sessions into, plus creating one for them. */
  #showProjectPicker(
    conversationIds: readonly string[],
    currentProjectId: string | null,
    event: MouseEvent | KeyboardEvent | undefined,
    anchorEl: HTMLElement,
  ): void {
    const { plugin, selection } = this.deps;
    const moveFailure = t('chat.projects.errors.move');
    const projects = projectsForPicker(plugin.projects.list());
    const menu = new Menu().setUseNativeMenu(false);
    for (const project of projects) {
      menu.addItem((menuItem) => {
        menuItem.setTitle(project.name).setIcon(projectIconId(project));
        if (project.id === currentProjectId) menuItem.setChecked(true);
        menuItem.onClick(() => {
          selection.clear();
          runSessionAction(
            () => plugin.conversationLifecycle.setPlacement(conversationIds, { projectId: project.id }),
            moveFailure,
          );
        });
      });
    }
    if (projects.length > 0) menu.addSeparator();
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.projects.menu.newProject'))
      .setIcon('folder-plus')
      .onClick(() => {
        selection.clear();
        createProject(plugin, {
          run: project => plugin.conversationLifecycle.setPlacement(conversationIds, { projectId: project.id }),
          failureMessage: moveFailure,
        });
      }));
    showMenuAt(menu, anchorEl, event);
  }

  /**
   * Deletes sessions, after one confirmation when requested. The conversation lifecycle owns the
   * running guard and, for `fromArchive`, keeps sessions that left the archive or `group` meanwhile.
   */
  async deleteSessions(
    conversationIds: readonly string[],
    options: { confirm: boolean; fromArchive: boolean; group?: SessionGroup; rerender: () => void },
  ): Promise<void> {
    const { plugin } = this.deps;
    const remove = (): Promise<void> => options.fromArchive
      ? plugin.conversationLifecycle.deleteArchived(conversationIds, options.group)
      : plugin.conversationLifecycle.delete(conversationIds);
    if (!options.confirm) {
      await remove();
      options.rerender();
      return;
    }

    const count = conversationIds.length;
    const confirmed = await confirmDelete(
      plugin.app,
      countText('confirmDelete', count),
    );
    if (!confirmed) return;

    try {
      await remove();
    } finally {
      options.rerender();
    }
  }

  /** Without a `group`, the actions apply to the listed `conversations`, which include folded delegates. */
  #addRestoreAndDeleteAll(
    menu: Menu,
    conversations: readonly ConversationMeta[],
    options: SessionActionOptions,
    group?: SessionGroup,
  ): void {
    const ids = conversations.map(conversation => conversation.id);
    const lifecycle = this.deps.plugin.conversationLifecycle;
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.sessions.menu.restoreAll'))
      .setIcon(ROW_ACTION_ICONS.restore)
      .setDisabled(ids.length === 0)
      .onClick(() => {
        runSessionAction(
          () => group ? lifecycle.restoreGroup(group) : lifecycle.restore(ids),
          t('chat.sessions.errors.restoreMany'),
        );
      }));
    menu.addItem(menuItem => menuItem
      .setTitle(t('chat.sessions.menu.deleteAll'))
      .setIcon(ROW_ACTION_ICONS.delete)
      .setDisabled(ids.length === 0)
      .onClick(() => {
        runSessionAction(async () => {
          // Resolved before confirming, so the count shown is what will be deleted.
          const memberIds = group ? await lifecycle.archivedMemberIds(group) : ids;
          if (memberIds.length === 0) return;
          await this.deleteSessions(memberIds, { confirm: true, fromArchive: true, group, rerender: options.onRerender });
        }, t('chat.sessions.errors.deleteMany'));
      }));
  }

  /** The original chat takes its delegates with it even from Search. Running sessions stay active. */
  #setArchivedWithFolded(row: SessionRow, isArchived: boolean): Promise<void> {
    const lifecycle = this.deps.plugin.conversationLifecycle;
    const { id } = row.conversation;
    const foldedIds = foldedIdsFor(row, isArchived);
    if (foldedIds.length === 0) return lifecycle.setArchived(id, isArchived);
    return isArchived ? lifecycle.archive([id, ...foldedIds]) : lifecycle.restore([id, ...foldedIds]);
  }

  /** `anchorEl` is where a follow-up menu opens for keyboard use. */

  #runRowAction(
    kind: SessionRowActionKind,
    row: SessionRow,
    options: SessionActionOptions,
    anchorEl: HTMLElement,
    event?: MouseEvent | KeyboardEvent,
  ): void {
    const { id } = row.conversation;
    if (kind === 'rename') {
      row.beginRename();
      return;
    }
    if (kind === 'mark-unread') {
      // Attention lives on the session, which a session not loaded since startup does not have yet.
      this.deps.plugin.sessionRuntimes.ensure({
        conversationId: id, providerId: row.conversation.providerId, draftModel: null,
      }).attention.markReviewRequired('completed');
      return;
    }
    if (kind === 'mark-read') {
      this.deps.plugin.sessionRuntimes.get(id)?.attention.acknowledgeReview();
      return;
    }
    if (kind === 'move-to-project') {
      const currentProjectId = this.deps.plugin.projects.get(row.conversation.projectId)?.id ?? null;
      this.#showProjectPicker([id], currentProjectId, event, anchorEl);
      return;
    }
    const failureMessage = t(ROW_ACTION_FAILURES[kind]);
    runSessionAction((): Promise<void> | undefined => {
      switch (kind) {
        case 'open-in-new-tab':
          return options.onOpenConversationInNewTab?.(id, true);
        case 'open-in-background-tab':
          return options.onOpenConversationInNewTab?.(id, false);
        case 'switch-to-open':
          return options.onSelectConversation(id);
        case 'open-parent':
          return row.conversation.origin ? options.onSelectConversation(row.conversation.origin.conversationId) : undefined;
        case 'assign-device':
          return options.onAssignConversationToDevice?.(id);
        case 'copy-session-id':
          return navigator.clipboard.writeText(id).then(() => { new Notice(t('chat.sessions.idCopied')); });
        case 'pin':
        case 'unpin':
          return this.deps.plugin.conversationLifecycle.setPinned([id], kind === 'pin');
        case 'archive':
        case 'restore':
          return this.#setArchivedWithFolded(row, kind === 'archive');
        case 'delete':
          return this.deleteSessions([id], {
            confirm: false, fromArchive: options.sessionActionMode === 'archived', rerender: options.onRerender,
          });
        case 'remove-from-project':
          return this.deps.plugin.conversationLifecycle.setPlacement([id], { projectId: null });
      }
    }, failureMessage);
  }
}
