import { Menu, Notice, setIcon } from 'obsidian';

import type { TitleGenerationService } from '@/core/providers/types';
import type { ConversationMeta, ProjectRecord, SessionManagerOrganization, SessionManagerSort } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getTaskFolder } from '@/features/chat/conversation/ChatArtifacts';
import { ConversationTitleGeneration } from '@/features/chat/conversation/ConversationTitleGeneration';
import { createProject } from '@/features/chat/projects/projectActions';
import { projectColorClasses } from '@/features/chat/projects/projectColor';
import { projectIconId } from '@/features/chat/projects/projectIcon';
import { moveProject, savedProjectOrder } from '@/features/chat/projects/projectOrder';
import {
  canMultiSelect,
  type SessionActionOptions,
  SessionActions,
  type SessionRow,
} from '@/features/chat/session-manager/SessionActions';
import { bindMenuToggle, createSessionHeaderAction, showMenuAt } from '@/features/chat/session-manager/sessionControls';
import { SessionDrag } from '@/features/chat/session-manager/SessionDrag';
import { SessionInlineRename } from '@/features/chat/session-manager/SessionInlineRename';
import {
  indexLineage,
  lineageCount,
  lineageFoldKey,
  lineageIcon,
  type SessionLineage,
} from '@/features/chat/session-manager/SessionLineage';
import {
  deriveSessionListModel,
  type ProjectListSection,
  type SessionListSection,
  sessionManagerSectionKey,
} from '@/features/chat/session-manager/SessionListOrganizer';
import {
  captureSessionListPosition,
  INITIAL_SESSION_LIST_POSITION,
  recordVisibleCount,
  restoreSessionListPosition,
} from '@/features/chat/session-manager/SessionListPosition';
import { type SessionMetadataOptions, SessionMetadataPopover } from '@/features/chat/session-manager/SessionMetadataPopover';
import { SessionMultiSelection } from '@/features/chat/session-manager/SessionMultiSelection';
import {
  canShowAttention,
  groupIndicatorKind,
  type HistoryConversationOpenState,
  type HistoryConversationStatus,
  indicatorPresentation,
  isCompletedReview,
  sessionIndicatorKind,
  sessionItemIcon,
  type SessionStatusDisplay,
  sessionStatusText,
  showsNeedsInput,
} from '@/features/chat/session-manager/SessionStatusPresentation';
import type { SessionStatusKind } from '@/features/chat/state/sessionStatus';
import type { DraftSeed } from '@/features/chat/tabs/types';
import { runSessionAction } from '@/features/chat/utils/runSessionAction';
import { t } from '@/i18n/i18n';
import { LiveListSorter } from '@/shared/components/LiveListSorter';

const DEFAULT_HISTORY_PAGE_SIZE = 100;

let sectionLabelSequence = 0;

/**
 * Names a section region by its visible header label. An `aria-label` on the region would make Obsidian show
 * it as a hover tooltip over every row inside.
 */
function labelSectionBy(section: HTMLElement, labelEl: HTMLElement): void {
  const id = `claudian-session-section-label-${++sectionLabelSequence}`;
  labelEl.setAttribute('id', id);
  section.setAttribute('aria-labelledby', id);
}

/** The group whose toggle holds focus; using one renders its list again, which would drop it. */
function findHeldToggle(container: HTMLElement): string | null {
  const { activeElement } = container.ownerDocument;
  return activeElement && container.contains(activeElement) ? activeElement.getAttribute('data-toggle-key') : null;
}

type HistoryRenderOptions = SessionActionOptions & SessionStatusDisplay & SessionMetadataOptions & {
  getConversationOpenState?: (id: string) => HistoryConversationOpenState;
  getConversationStatus?: (id: string) => HistoryConversationStatus;
  pageSize?: number;
  visibleCount?: number;
  showMetadataPopover?: boolean;
  organization?: SessionManagerOrganization;
  /** Divides an unpinned flat list into recency groups. */
  groupByRecency?: boolean;
  sort?: SessionManagerSort;
  /**
   * Whether a group (Linked content, project) or a whole section (`sessionManagerSectionKey`) is collapsed, by its
   * key; the surface owns the state and each kind's default. A lineage fold passes the default its contents give.
   * Without it everything is expanded.
   */
  isGroupCollapsed?: (groupKey: string, defaultCollapsed?: boolean) => boolean;
  /** Group all delegates under the original chat. The compact quick switcher lists every row. */
  showLineageFolds?: boolean;
  onGroupCollapseChange?: (groupKey: string, collapsed: boolean) => void;
  onGroupKeysChange?: (groupKeys: readonly string[]) => void;
  onStartDraft?: (seed: DraftSeed) => Promise<void>;
  pinnedLinkedContentPaths?: ReadonlySet<string>;
  preserveListState?: boolean;
  /**
   * Which elements the surface's stylesheet scrolls: each section on its own (the persistent sidebar), or the whole
   * list (the default, as the compact menu does). Scroll capture and restoration follow it.
   */
  scrollLayout?: 'sections' | 'list';
  showPinnedSection?: boolean;
  showArchivedSection?: boolean;
  historyHeaderLabel?: string;
  /** Fills the Sessions section header's actions while the list is built, before its scroll is restored. */
  renderSessionsHeaderActions?: (header: HTMLElement) => void;
  allowConversationSelection?: boolean;
  /** The list only chooses a session, so its rows, groups and headers offer no actions. */
  isPicker?: boolean;
  /** Marks the chats outside any task on hover and focus, while another kind of chat is on offer. */
  showQuickChatMark?: boolean;
  searchQuery?: string;
  onRequestInlineRename?: (request: {
    beginRename: (item: HTMLElement) => void;
    conversationId: string;
  }) => void;
};

/** One list render's options with the model's folded sessions, which every row and group of the render reads. */
type ListRenderOptions = HistoryRenderOptions & {
  readonly delegatesByRoot: ReadonlyMap<string, readonly ConversationMeta[]>;
  readonly rendered: RenderedList;
};

/** A row of a rendered list, with the status it presents. */
interface RenderedRow {
  readonly item: HTMLElement;
  readonly conversation: ConversationMeta;
  readonly statusKey: string;
}

/**
 * Status-derived state outside a render's rows. It is stale when only a rebuild can present the change (a fold's
 * indicator or default expansion, a recency regroup); otherwise it patches itself in place (a group header).
 */
interface RenderedAggregate {
  isStale?(): boolean;
  refresh?(): void;
}

/** What a status refresh needs from one list render: its rows and the status-derived state outside them. */
interface RenderedList {
  readonly rows: RenderedRow[];
  readonly aggregates: RenderedAggregate[];
  /** Statuses read while presenting, so a group and its rows share one lookup; cleared when status changes. */
  readonly statuses: Map<string, HistoryConversationStatus>;
}

type HistorySurfaceRenderOptions = Omit<HistoryRenderOptions, 'onRerender'> & {
  onRerender?: () => void;
};

export interface SessionBrowserDeps {
  plugin: ChatFeatureHost;
  getCurrentConversationId: () => string | null;
  getDraft?: () => DraftSeed | undefined;
  getTitleGenerationService: () => TitleGenerationService | null;
  onListChanged: () => void;
}

function isNewTabModifierClick(event: MouseEvent): boolean {
  return !event.altKey && !event.shiftKey && (event.metaKey || event.ctrlKey);
}

export class SessionBrowser {
  private readonly metadataPopover = new SessionMetadataPopover(
    id => this.deps.plugin.profiles.get(id)?.name,
    () => this.isDragging || this.inlineRename.isActive,
  );
  private readonly selection = new SessionMultiSelection();
  private readonly inlineRename = new SessionInlineRename();
  private readonly drag = new SessionDrag({
    onDragStart: () => this.metadataPopover.close(),
    onDrop: (conversationIds, target) => this.actions.placeSessions(conversationIds, target),
  });
  private readonly projectSorter = new LiveListSorter({
    // Row controls keep their own clicks.
    ignoreSelector: '.claudian-session-group-menu-action, .claudian-session-group-new-action',
    onDragStart: () => this.metadataPopover.close(),
    onDrop: (projectId, targetId, placement) => moveProject(this.deps.plugin, projectId, targetId, placement)
      .catch(() => {
        new Notice(t('chat.projects.errors.reorder'));
      }),
  });
  private readonly actions: SessionActions;
  private readonly titles: ConversationTitleGeneration;
  /** The latest list rendered into each container, for status refreshes that keep its rows. */
  readonly #rendered = new WeakMap<HTMLElement, ListRenderOptions>();

  constructor(private readonly deps: SessionBrowserDeps) {
    this.titles = new ConversationTitleGeneration({
      host: deps.plugin,
      getService: () => deps.getTitleGenerationService(),
      onChanged: () => deps.onListChanged(),
    });
    this.actions = new SessionActions({ plugin: deps.plugin, selection: this.selection });
  }

  /** A session or project from the list is being dragged. */
  get isDragging(): boolean {
    return this.drag.isDragging || this.projectSorter.isDragging;
  }

  dispose(): void {
    this.drag.end();
    this.projectSorter.dispose();
    this.selection.clear();
    this.inlineRename.cancel();
    this.metadataPopover.dispose();
  }

  /**
   * Holds a render of the surface that shows the sortable list while a project is lifted or its drop is saving, so
   * the gesture and dropped layout survive; the latest held render runs when the drag ends.
   */
  deferWhileSortingProjects(render: () => void): boolean {
    return this.projectSorter.deferRender(render);
  }

  cancelInlineRename(): boolean {
    return this.inlineRename.cancel();
  }

  clearSelection(): void {
    this.selection.clear();
  }

  /**
   * Re-presents the rows of the list in `container` whose session status (open, current, running, attention)
   * changed, keeping every other row, and patches group headers in place. Returns false when the list must be
   * rebuilt instead: nothing current was rendered there, or the change reaches a fold or regroups by recency.
   */
  refreshStatus(container: HTMLElement): boolean {
    const options = this.#rendered.get(container);
    if (!options || options.signal?.aborted) return false;
    const list = options.rendered;
    list.statuses.clear();
    if (list.aggregates.some(aggregate => aggregate.isStale?.())) return false;
    const connected = list.rows.filter(row => row.item.isConnected);
    const changed = connected.filter(row => (
      this.#rowStatusKey(row.conversation, options) !== row.statusKey
    ));
    // A row being renamed keeps its editor only through a rebuild.
    if (changed.some(row => row.item.querySelector('.claudian-rename-input'))) return false;
    list.rows.splice(0, list.rows.length, ...connected.filter(row => !changed.includes(row)));
    for (const row of changed) {
      const hadFocus = row.item.contains(row.item.ownerDocument.activeElement);
      this.metadataPopover.closeFor(row.item);
      // Built in the row's list, so it belongs to that window's document, then moved into the row's place.
      const item = this.#createConversationItem(row.item.parentElement!, row.conversation, options);
      row.item.replaceWith(item);
      if (hadFocus) {
        const focusTarget = item.getAttribute('tabindex') === '0'
          ? item
          : item.querySelector<HTMLElement>('[tabindex="0"]');
        focusTarget?.focus({ preventScroll: true });
      }
    }
    for (const aggregate of list.aggregates) aggregate.refresh?.();
    return true;
  }

  /** Renders the session list into a surface-owned container. */
  renderHistoryDropdown(
    container: HTMLElement,
    options: HistorySurfaceRenderOptions,
  ): void {
    this.#renderHistoryItems(container, {
      ...options,
      onRerender: options.onRerender
        ?? (() => this.renderHistoryDropdown(container, options)),
    });
  }

  #renderHistoryItems(
    container: HTMLElement,
    options: HistoryRenderOptions,
  ): void {
    const { plugin } = this.deps;
    if (options.signal?.aborted) return;
    const canDrag = this.#canDrag(options);
    if (options.showMetadataPopover) {
      this.metadataPopover.close();
    }
    this.selection.beginRender(container, options.searchQuery ?? '', canMultiSelect(options));
    if (canDrag) {
      this.drag.beginRender(container);
      this.projectSorter.beginRender();
    } else {
      this.drag.end();
    }

    const sectionScrolling = options.scrollLayout === 'sections';
    const previousPosition = options.preserveListState
      ? captureSessionListPosition(container, sectionScrolling)
      : INITIAL_SESSION_LIST_POSITION;
    const organization = options.organization ?? 'list';
    const isGrouped = organization === 'linked-content';
    const groupTasks = isGrouped && plugin.settings.enableExperimentalChat;

    const restoreRename = options.preserveListState ? this.inlineRename.preserveWithin(container) : undefined;
    if (!restoreRename) this.inlineRename.releaseWithin(container);
    const heldToggle = findHeldToggle(container);
    container.empty();

    const conversations = plugin.getConversationList();
    const model = deriveSessionListModel(conversations, {
      organization,
      groupTasks,
      sort: options.sort ?? 'last-updated',
      language: options.language ?? 'en',
      scope: options.sessionScope,
      searchQuery: options.searchQuery,
      showPinnedSection: options.showPinnedSection,
      pinnedLinkedContentPaths: options.pinnedLinkedContentPaths,
      projects: plugin.projects,
      projectOrder: savedProjectOrder(plugin.settings),
      isGroupCollapsed: options.isGroupCollapsed,
      contentExists: options.contentExists,
      contentIsNote: options.contentIsNote,
      groupByRecency: options.groupByRecency || groupTasks ? { now: Date.now() } : undefined,
      foldLineage: options.showLineageFolds,
    });
    const { conversationsByLinkedContent, pinnedContentSections, sections } = model;
    // Indexed on the first hover. Counts what this list can show: the archive's children in the archive, active
    // ones outside it.
    let lineageOf: ((conversation: ConversationMeta) => SessionLineage) | null = null;
    const listOptions: ListRenderOptions = {
      ...options,
      delegatesByRoot: model.delegatesByRoot,
      showLineageFolds: options.showLineageFolds && !model.hasSearchTerms,
      rendered: { rows: [], aggregates: [], statuses: new Map() },
      getLineage: options.getLineage ?? (conversation => {
        lineageOf ??= indexLineage(conversations.filter(candidate => (
          options.sessionScope === undefined || !!candidate.isArchived === (options.sessionScope === 'archived')
        )));
        return lineageOf(conversation);
      }),
    };
    this.#rendered.set(container, listOptions);
    // Before the section headers, whose actions read the groups.
    if (model.groupKeys) options.onGroupKeysChange?.(model.groupKeys);
    const showSessionSections = options.showPinnedSection || options.showArchivedSection || model.projectSections !== null;

    let list: HTMLElement;
    let sessionList: HTMLElement;
    let pinnedList: HTMLElement | null = null;
    let projectsList: HTMLElement | null = null;
    if (showSessionSections) {
      list = container.createDiv({ cls: 'claudian-history-list' });
      const hasPinned = model.pinnedProjectSections.length > 0
        || model.pinnedConversations.length > 0
        || pinnedContentSections.length > 0;
      // With nothing pinned, the header alone is a drop target that shows only while a drag is in progress.
      if (hasPinned || canDrag) {
        const pinnedSection = list.createDiv({
          cls: ['claudian-history-section', hasPinned ? 'claudian-history-section--pinned' : ''].filter(Boolean).join(' '),
          attr: { role: 'region' },
        });
        const pinnedHeader = pinnedSection.createDiv({
          cls: 'claudian-history-header claudian-session-section-header',
        });
        labelSectionBy(pinnedSection, pinnedHeader.createSpan({
          cls: 'claudian-history-section-label',
          text: t('chat.sessions.pinned'),
        }));
        if (hasPinned) {
          pinnedList = pinnedSection.createDiv({
            cls: 'claudian-history-section-items',
          });
          if (canDrag) this.drag.attachTarget(pinnedSection, { kind: 'pinned' });
          // Like the Projects section, pinned projects show even when no session matches.
          for (const projectSection of model.pinnedProjectSections) {
            this.#renderProjectSection(pinnedList, projectSection, listOptions, model.conversationsByProject);
          }
        } else {
          this.drag.attachPinnedPlaceholder(pinnedSection);
        }
      }
      // An empty Projects section only offers to create one, which a picker does not.
      if (model.projectSections && (model.projectSections.length > 0 || !options.isPicker)) {
        projectsList = this.#renderProjectsSection(list, model.projectSections, listOptions, model.conversationsByProject);
      }

      const sessionsLabel = t(options.showArchivedSection ? 'chat.sessions.archived' : 'chat.sessions.title');
      const sessionsSection = list.createDiv({
        cls: [
          'claudian-history-section',
          options.showArchivedSection
            ? 'claudian-history-section--archived'
            : 'claudian-history-section--sessions',
        ].join(' '),
        attr: { role: 'region' },
      });
      const sessionsHeader = sessionsSection.createDiv({
        cls: [
          'claudian-history-header',
          'claudian-session-section-header',
          'claudian-session-list-header',
        ].join(' '),
      });
      sessionList = sessionsSection.createDiv({
        cls: 'claudian-history-section-items claudian-session-list-items',
      });
      if (canDrag) this.drag.attachTarget(sessionsSection, { kind: 'sessions' });
      this.#renderSectionToggle(
        sessionsSection,
        sessionsHeader,
        sessionsLabel,
        sessionList,
        sessionManagerSectionKey(options.showArchivedSection ? 'archived' : 'sessions'),
        options,
      );
      options.renderSessionsHeaderActions?.(sessionsHeader);
    } else {
      const dropdownHeader = container.createDiv({ cls: 'claudian-history-header' });
      dropdownHeader.createSpan({ text: options.historyHeaderLabel ?? t('chat.sessions.title') });
      list = container.createDiv({ cls: 'claudian-history-list' });
      sessionList = list;
    }

    const pageSize = Math.max(1, options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE);
    const visibleCount = Math.max(
      pageSize,
      options.visibleCount ?? previousPosition.visibleCount,
    );
    recordVisibleCount(list, visibleCount);
    const restorePosition = (): void => {
      restoreRename?.();
      restoreSessionListPosition(
        previousPosition,
        sectionScrolling ? sessionList : list,
        pinnedList,
        sectionScrolling ? projectsList : null,
      );
      if (heldToggle !== null) {
        Array.from(container.querySelectorAll<HTMLElement>('[data-toggle-key]'))
          .find(toggle => toggle.dataset.toggleKey === heldToggle)?.focus({ preventScroll: true });
      }
    };

    if (model.isEmpty) {
      sessionList.createDiv({
        cls: 'claudian-history-empty',
        text: model.hasSearchTerms ? t('chat.sessions.noMatch') : t('chat.sessions.empty'),
      });
      restorePosition();
      return;
    }

    const { visibleConversationTotal } = model;
    let renderedConversationCount = 0;
    const linkedContentConversations = (section: SessionListSection): readonly ConversationMeta[] => (
      section.contentPath
        ? conversationsByLinkedContent.get(section.contentPath) ?? []
        : section.conversations
    );

    if (pinnedList) {
      for (const section of pinnedContentSections) {
        const remainingVisibleCount = visibleCount - renderedConversationCount;
        const isCollapsed = options.isGroupCollapsed?.(section.key) ?? false;
        const visibleConversations = isCollapsed || remainingVisibleCount <= 0
          ? []
          : section.conversations.slice(0, remainingVisibleCount);
        this.#renderChatGroup(
          pinnedList,
          section,
          visibleConversations,
          isCollapsed,
          listOptions,
          linkedContentConversations(section),
        );
        renderedConversationCount += visibleConversations.length;
      }

      const visiblePinnedConversations = model.pinnedConversations.slice(
        0,
        Math.max(0, visibleCount - renderedConversationCount),
      );
      for (const conversation of visiblePinnedConversations) {
        this.#renderHistoryConversationItem(pinnedList, conversation, listOptions);
      }
      renderedConversationCount += visiblePinnedConversations.length;
    }

    for (const section of sections) {
      const remainingVisibleCount = visibleCount - renderedConversationCount;
      // Defer the next group's date actions with its rows. Trailing collapsed groups have no Load more.
      if (groupTasks && remainingVisibleCount <= 0 && renderedConversationCount < visibleConversationTotal) break;
      const isCollapsed = isGrouped && section.kind !== 'list'
        && (options.isGroupCollapsed?.(section.key) ?? false);
      const visibleConversations = isCollapsed || remainingVisibleCount <= 0
        ? []
        : section.conversations.slice(0, remainingVisibleCount);
      if (!isGrouped && visibleConversations.length === 0) break;

      const divider = section.kind === 'recency' ? section : section.divider;
      if (divider) {
        this.#renderRecencyDivider(sessionList, divider, listOptions);
        const { regroupsAt } = divider;
        if (regroupsAt !== undefined) listOptions.rendered.aggregates.push({ isStale: () => Date.now() >= regroupsAt });
      }
      if (isGrouped && section.kind !== 'list') {
        this.#renderChatGroup(
          sessionList,
          section,
          visibleConversations,
          isCollapsed,
          listOptions,
          linkedContentConversations(section),
        );
      } else {
        for (const conversation of visibleConversations) {
          this.#renderHistoryConversationItem(sessionList, conversation, listOptions);
        }
      }
      renderedConversationCount += visibleConversations.length;
    }

    if (renderedConversationCount < visibleConversationTotal && !options.signal?.aborted) {
      const loadMoreButton = sessionList.createEl('button', {
        cls: 'claudian-history-load-more',
        text: t('chat.sessions.loadMore', { count: visibleConversationTotal - renderedConversationCount }),
      });
      loadMoreButton.addEventListener('click', () => {
        if (options.signal?.aborted) return;
        const nextVisibleCount = visibleCount + pageSize;
        if (options.preserveListState) {
          recordVisibleCount(list, nextVisibleCount);
          options.onRerender();
          return;
        }
        this.#renderHistoryItems(container, {
          ...options,
          visibleCount: nextVisibleCount,
        });
      });
    }

    restorePosition();
  }

  #renderChatGroup(
    list: HTMLElement,
    section: SessionListSection,
    visibleConversations: readonly ConversationMeta[],
    isCollapsed: boolean,
    options: ListRenderOptions,
    linkedContentConversations: readonly ConversationMeta[],
    projectId?: string,
  ): void {
    const { groupHeader, groupStatus } = this.#createGroupHeader(
      list,
      section,
      isCollapsed,
      options,
      [`claudian-session-group-header--${section.kind}`],
      projectId,
    );
    const toggle = groupHeader.createEl('button', {
      cls: 'claudian-session-group-toggle',
      attr: { type: 'button', 'aria-expanded': String(!isCollapsed), 'data-toggle-key': section.key },
    });
    const path = section.taskFolderPath ?? section.contentPath;
    const missing = section.kind === 'missing'
      || (section.kind === 'task' && !!path && !getTaskFolder(this.deps.plugin.app, path));
    if (path) {
      groupHeader.setAttribute(section.taskFolderPath ? 'data-task-folder' : 'data-content-path', path);
      groupHeader.setAttribute('title', path);
    }
    const icon = toggle.createSpan({ cls: 'claudian-session-group-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(icon, missing ? 'file-question' : section.taskFolderPath ? 'list-checks' : path ? 'link' : 'inbox');
    setIcon(toggle.createSpan({ cls: 'claudian-session-nav-icon claudian-session-group-chevron', attr: { 'aria-hidden': 'true' } }), 'chevron-right');
    toggle.createSpan({ cls: 'claudian-session-group-label', text: section.label ?? '' });
    if (missing) toggle.createSpan({ cls: 'claudian-session-group-status', text: t('chat.sessions.missing') });
    groupStatus.place();

    const startDraft = options.onStartDraft;
    if (path && !missing && startDraft && options.sessionActionMode !== 'archived' && !options.isPicker) {
      const name = section.label ?? path;
      const seed: DraftSeed = section.taskFolderPath
        ? { projectId, chatRole: 'orchestrator', taskFolderPath: path }
        : { projectId, linkedContentPath: path };
      const button = groupHeader.createEl('button', {
        cls: 'claudian-session-group-new-action',
        attr: {
          type: 'button',
          'aria-label': t(section.taskFolderPath ? 'chat.sessions.newInTask' : 'chat.sessions.newForNote', { name }),
        },
      });
      setIcon(button, 'plus');
      button.addEventListener('click', event => {
        event.stopPropagation();
        runSessionAction(() => startDraft(seed), t('chat.sessions.errors.start'));
      });
    }

    const groupBody = list.createDiv({
      cls: [
        'claudian-session-group-body',
        isCollapsed ? 'claudian-session-group-body--collapsed' : '',
      ].filter(Boolean).join(' '),
    });
    groupBody.setAttribute('data-group-key', section.key);

    const toggleGroup = (): void => {
      const collapsed = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      groupBody.toggleClass('claudian-session-group-body--collapsed', collapsed);
      groupStatus.setCollapsed(collapsed);
      options.onGroupCollapseChange?.(section.key, collapsed);
      options.onRerender();
    };
    groupHeader.addEventListener('click', toggleGroup);

    const contentPath = section.contentPath;
    const buildGroupMenu = contentPath && !projectId
      ? this.actions.groupMenu(
          {
            conversations: this.#withDelegates(linkedContentConversations, options),
            linkedContent: {
              path: contentPath,
              kind: section.kind,
              isPinned: options.pinnedLinkedContentPaths?.has(contentPath) ?? false,
            },
          },
          options,
          conversation => this.#statusOf(conversation, options).isRunning,
        )
      : null;
    if (buildGroupMenu) this.#openMenuOnContextMenu(groupHeader, buildGroupMenu);

    for (const conversation of visibleConversations) {
      this.#renderHistoryConversationItem(groupBody, conversation, options);
    }
  }

  /**
   * A group's header row: its kind, and the status a collapsed group shows from its members, their most urgent
   * indicator and review attention. The header owns that status and patches it in place when member status or an
   * in-place expansion changes it; the caller fills the row and places the indicator.
   */
  #createGroupHeader(
    list: HTMLElement,
    section: SessionListSection,
    isCollapsed: boolean,
    options: ListRenderOptions,
    modifierClasses: readonly string[],
    projectId?: string,
  ): {
    groupHeader: HTMLElement;
    groupStatus: {
      /** Puts the indicator after the header's content so far, where a patch keeps it. */
      place(): void;
      setCollapsed(collapsed: boolean): void;
    };
  } {
    const members = this.#sectionMembers(section, options);
    const readStatus = (): { kind: SessionStatusKind | null; showsReview: boolean } => {
      const statuses = members.map(conversation => this.#renderStatus(conversation, options));
      const kind = groupIndicatorKind(statuses, options);
      const hasReviewConversation = canShowAttention(options)
        && statuses.some(({ attention }) => isCompletedReview(attention));
      return { kind, showsReview: (kind === null || kind === 'unread') && hasReviewConversation };
    };
    let status = readStatus();
    let collapsed = isCollapsed;
    // The element the indicator follows, or null when it leads the header.
    let anchor: Element | null = null;
    let indicator: HTMLElement | null = null;
    const groupHeader = list.createDiv({
      cls: ['claudian-session-group-header', ...modifierClasses].join(' '),
    });
    groupHeader.setAttribute('data-group-kind', section.kind);

    const presentIndicator = (): void => {
      const next = status.kind === null
        ? null
        : this.#createSessionStatusIndicator(groupHeader, status.kind, true, collapsed);
      if (indicator) {
        if (next) indicator.replaceWith(next); else indicator.remove();
      } else if (next) {
        if (anchor) anchor.after(next); else groupHeader.prepend(next);
      }
      indicator = next;
    };
    const presentCollapsedState = (): void => {
      const draft = options.sessionActionMode === 'active' && !options.isPicker ? this.deps.getDraft?.() : undefined;
      const current = draft && draft.projectId === projectId && draft.taskFolderPath === section.taskFolderPath
        && draft.linkedContentPath === section.contentPath;
      if (current) groupHeader.setAttribute('aria-current', 'true');
      else groupHeader.removeAttribute('aria-current');
      groupHeader.toggleClass('claudian-session-group-header--attention', status.showsReview && collapsed);
      indicator?.toggleClass(
        status.kind === 'running'
          ? 'claudian-session-group-running-indicator--visible'
          : 'claudian-session-group-status-indicator--visible',
        collapsed,
      );
    };
    presentCollapsedState();
    options.rendered.aggregates.push({
      refresh: () => {
        const current = readStatus();
        const kindChanged = current.kind !== status.kind;
        status = current;
        if (kindChanged) presentIndicator();
        presentCollapsedState();
      },
    });
    return {
      groupHeader,
      groupStatus: {
        place: () => {
          anchor = groupHeader.lastElementChild;
          presentIndicator();
        },
        setCollapsed: (value) => {
          collapsed = value;
          presentCollapsedState();
        },
      },
    };
  }

  /** Right-click opens the menu as a shortcut; a focusable control keeps it reachable by keyboard. */
  #openMenuOnContextMenu(el: HTMLElement, buildMenu: () => Menu): void {
    el.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      buildMenu().showAtMouseEvent(event);
    });
  }

  /**
   * A section header's label as a native toggle that hides the section's items in place, so keyboard focus
   * stays on it; the surface keeps the state with its group collapse. The header actions are its siblings.
   */
  #renderSectionToggle(
    section: HTMLElement,
    header: HTMLElement,
    label: string,
    items: HTMLElement,
    key: string,
    options: HistoryRenderOptions,
  ): void {
    const isCollapsed = options.isGroupCollapsed?.(key) ?? false;
    const toggle = header.createEl('button', {
      cls: 'claudian-history-section-toggle',
      attr: { type: 'button', 'aria-expanded': isCollapsed ? 'false' : 'true' },
    });
    labelSectionBy(section, toggle.createSpan({ cls: 'claudian-history-section-label', text: label }));
    items.hidden = isCollapsed;
    toggle.addEventListener('click', () => {
      const collapsed = !items.hidden;
      items.hidden = collapsed;
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      options.onGroupCollapseChange?.(key, collapsed);
    });
  }

  /**
   * The projects section: its header with the project actions (outside the archive, where projects are only
   * restored or deleted), and one collapsible row per project.
   */
  #renderProjectsSection(
    list: HTMLElement,
    projectSections: readonly ProjectListSection[],
    options: ListRenderOptions,
    conversationsByProject: ReadonlyMap<string, readonly ConversationMeta[]>,
  ): HTMLElement {
    const label = t('chat.projects.header');
    const section = list.createDiv({
      cls: 'claudian-history-section claudian-history-section--projects',
      attr: { role: 'region' },
    });
    const header = section.createDiv({
      cls: 'claudian-history-header claudian-session-section-header claudian-session-projects-header',
    });
    const items = section.createDiv({ cls: 'claudian-history-section-items claudian-session-project-items' });
    this.#renderSectionToggle(section, header, label, items, sessionManagerSectionKey('projects'), options);
    if (options.sessionScope !== 'archived' && !options.isPicker) {
      const actions = header.createDiv({ cls: 'claudian-session-header-actions' });
      createSessionHeaderAction(actions, 'plus', t('chat.projects.newProjectAction'), () => createProject(this.deps.plugin));
    }
    for (const projectSection of projectSections) {
      this.#renderProjectSection(items, projectSection, options, conversationsByProject);
    }
    return items;
  }

  /**
   * One project: a header of native buttons (the toggle, New session, and the actions menu, so each stays
   * reachable by keyboard without nesting) over its member rows.
   */
  #renderProjectSection(
    list: HTMLElement,
    section: ProjectListSection,
    options: ListRenderOptions,
    conversationsByProject: ReadonlyMap<string, readonly ConversationMeta[]>,
  ): void {
    const { project } = section;
    const label = project.name;
    const isCollapsed = options.isGroupCollapsed?.(section.key) ?? false;
    const { groupHeader, groupStatus } = this.#createGroupHeader(
      list,
      section,
      isCollapsed,
      options,
      [
        'claudian-session-group-header--project',
        // An expanded colored project draws its header and members as one card.
        ...(isCollapsed ? [] : ['claudian-session-group-header--expanded']),
        ...projectColorClasses(project.color),
      ],
      project.id,
    );
    groupHeader.setAttribute('data-project-id', project.id);
    const dropTarget = { kind: 'project', projectId: project.id } as const;
    const canDrag = this.#canDrag(options);
    if (canDrag) this.drag.attachTarget(groupHeader, dropTarget);
    const projectSortRow = { id: project.id, group: project.isPinned ? 'pinned' : 'unpinned' };

    // Named by its visible label: an aria-label would show Obsidian's hover tooltip.
    const toggle = groupHeader.createEl('button', {
      cls: 'claudian-session-group-toggle',
      attr: {
        type: 'button',
        'aria-expanded': isCollapsed ? 'false' : 'true',
        'data-toggle-key': section.key,
      },
    });
    // A chosen icon does not open with the group, so it dims while collapsed instead.
    const icon = toggle.createSpan({
      cls: project.icon ? 'claudian-session-group-icon claudian-session-group-icon--custom' : 'claudian-session-group-icon',
    });
    icon.setAttribute('aria-hidden', 'true');
    setIcon(icon, projectIconId(project, !isCollapsed));
    toggle.createSpan({ cls: 'claudian-session-group-label', text: label });

    groupStatus.place();
    if (!options.isPicker) this.#renderProjectActions(groupHeader, project, options, conversationsByProject);

    toggle.addEventListener('click', () => {
      options.onGroupCollapseChange?.(section.key, !isCollapsed);
      options.onRerender();
    });

    if (isCollapsed) {
      if (canDrag) this.projectSorter.attach([groupHeader], projectSortRow);
      return;
    }
    const groupBody = list.createDiv({
      cls: ['claudian-session-group-body', 'claudian-session-group-body--project', ...projectColorClasses(project.color)],
    });
    groupBody.setAttribute('data-group-key', section.key);
    if (canDrag) {
      this.drag.attachTarget(groupBody, dropTarget);
      this.projectSorter.attach([groupHeader, groupBody], projectSortRow);
    }
    if (section.conversations.length === 0) {
      groupBody.createDiv({ cls: 'claudian-session-project-empty', text: t('chat.projects.noSessions') });
      return;
    }
    if (section.groups) {
      for (const group of section.groups) {
        if (group.kind === 'list') {
          this.#renderHistoryConversationItem(groupBody, group.conversations[0], options);
        } else {
          const collapsed = options.isGroupCollapsed?.(group.key) ?? false;
          this.#renderChatGroup(groupBody, group, collapsed ? [] : group.conversations, collapsed, options, group.conversations, project.id);
        }
      }
      return;
    }
    for (const conversation of section.conversations) {
      this.#renderHistoryConversationItem(groupBody, conversation, options);
    }
  }

  /** A project row's actions: its menu, which a right-click also opens, and New session. */
  #renderProjectActions(
    groupHeader: HTMLElement,
    project: ProjectRecord,
    options: ListRenderOptions,
    conversationsByProject: ReadonlyMap<string, readonly ConversationMeta[]>,
  ): void {
    const buildMenu = (): Menu => this.actions.projectMenu(
      project,
      conversationsByProject.get(project.id) ?? [],
      conversation => this.#statusOf(conversation, options).isRunning,
    );
    const actionsButton = groupHeader.createEl('button', {
      cls: 'claudian-session-group-menu-action',
      attr: {
        type: 'button',
        'aria-label': t('chat.projects.actionsFor', { name: project.name }),
        'aria-haspopup': 'menu',
      },
    });
    setIcon(actionsButton, 'more-horizontal');
    actionsButton.addEventListener('click', event => event.stopPropagation());
    bindMenuToggle(actionsButton, () => {
      const menu = buildMenu();
      showMenuAt(menu, actionsButton);
      return menu;
    });
    this.#openMenuOnContextMenu(groupHeader, buildMenu);

    const startDraft = options.onStartDraft;
    if (!startDraft || project.isArchived) return;
    const newButton = groupHeader.createEl('button', {
      cls: 'claudian-session-group-new-action',
      attr: { type: 'button', 'aria-label': t('chat.projects.newSessionIn', { name: project.name }) },
    });
    setIcon(newButton, 'plus');
    const start = (seed: DraftSeed) => runSessionAction(
      () => startDraft({ ...seed, projectId: project.id }),
      t('chat.projects.errors.start'),
    );
    if (!this.deps.plugin.settings.enableExperimentalChat) {
      newButton.addEventListener('click', () => start({}));
      return;
    }
    newButton.setAttribute('aria-haspopup', 'menu');
    bindMenuToggle(newButton, () => {
      const menu = new Menu().setUseNativeMenu(false);
      menu.addItem(item => item.setTitle(t('chat.context.newChat')).setIcon('square-pen')
        .onClick(() => start({ chatRole: 'orchestrator' })));
      menu.addItem(item => item.setTitle(t('chat.context.quickChat')).setIcon('feather')
        .onClick(() => start({})));
      showMenuAt(menu, newButton);
      return menu;
    });
  }

  #renderHistoryConversationItem(
    list: HTMLElement,
    conversation: ConversationMeta,
    options: ListRenderOptions,
  ): void {
    if (options.signal?.aborted) return;

    const children = options.showLineageFolds ? options.delegatesByRoot.get(conversation.id) : undefined;
    // The disclosure overlays the row as its sibling, so it stays put when the row refreshes or shows actions.
    // The scheduled recipient drawer uses its own full-width envelope tab.
    const line = children?.length && !options.isPicker ? list.createDiv({ cls: 'claudian-session-parent' }) : list;
    this.#createConversationItem(line, conversation, options);
    if (children?.length) this.#renderDelegateFold(line, conversation, children, options);
  }

  /** Appends a session row presenting its current status, recorded so a status refresh can replace it alone. */
  #createConversationItem(list: HTMLElement, conversation: ConversationMeta, options: ListRenderOptions): HTMLElement {
    const conversationStatus = this.#renderStatus(conversation, options);
    const { openState, isRunning } = conversationStatus;
    const attention = canShowAttention(options) ? conversationStatus.attention ?? null : null;
    const showReviewState = attention !== null && isCompletedReview(attention);
    const sessionStatusKind = sessionIndicatorKind(conversationStatus, options);
    const needsInput = showsNeedsInput(conversationStatus, options);
    const showRunningPresentation = isRunning && !needsInput
      && sessionStatusKind !== 'action-required';
    const isCurrent = openState === 'current';
    const isOpen = openState === 'open';
    const isSelectable = !isCurrent && options.allowConversationSelection !== false;
    const item = list.createDiv({
      cls: [
        'claudian-history-item',
        isCurrent ? 'active' : '',
        isOpen ? 'open' : '',
        showRunningPresentation ? 'running' : '',
        needsInput ? 'claudian-history-item--needs-input' : '',
        showReviewState ? 'claudian-history-item--attention' : '',
        options.allowConversationSelection === false
          ? 'claudian-history-item--noninteractive'
          : '',
      ].filter(Boolean).join(' '),
    });
    item.setAttribute('data-open-state', openState);
    item.setAttribute('data-conversation-id', conversation.id);
    if (options.isPicker) {
      item.addClass('claudian-provider-stamp');
      item.dataset.provider = conversation.providerId;
    }
    item.setAttribute('data-running', isRunning ? 'true' : 'false');
    item.setAttribute('data-tab-location', conversationStatus.location ?? 'current-view');
    if (typeof conversationStatus.tabIndex === 'number') {
      item.setAttribute('data-tab-index', String(conversationStatus.tabIndex));
    }

    const iconEl = item.createDiv({ cls: 'claudian-history-item-icon' });
    setIcon(iconEl, sessionItemIcon(openState, showRunningPresentation, needsInput));

    const content = item.createDiv({ cls: 'claudian-history-item-content' });
    const titleEl = content.createDiv({
      cls: 'claudian-history-item-title',
      text: conversation.title,
    });
    if (conversation.origin) {
      // Decorative: the metadata popover names the session that started this one.
      const lineageEl = titleEl.createSpan({ cls: 'claudian-history-item-lineage', attr: { 'aria-hidden': 'true' } });
      setIcon(lineageEl, lineageIcon(conversation.origin.kind));
      titleEl.prepend(lineageEl);
    }
    if (options.showQuickChatMark && !conversation.chatMembership) {
      const markEl = content.createSpan({ cls: 'claudian-session-quick-mark', attr: { 'aria-hidden': 'true' } });
      setIcon(markEl, 'feather');
      content.addClass('claudian-history-item-content--quick');
      content.setAttribute('aria-description', t('chat.context.quickChat'));
    }
    if (options.showMetadataPopover) {
      const focusTarget = isSelectable ? content : item;
      focusTarget.setAttribute('tabindex', '0');
      this.metadataPopover.attach(item, focusTarget, conversation, options);
      if (options.showOpenStateLabels && openState === 'open' && conversationStatus.location !== 'other-view'
        && conversationStatus.tabIndex !== undefined) {
        item.createSpan({
          cls: 'claudian-history-tab-number', text: String(conversationStatus.tabIndex),
          attr: { 'aria-label': sessionStatusText(conversationStatus, conversation.lastActivityAt, true) },
        });
      }
    } else {
      // Without the metadata popover, a native tooltip shows the full title.
      titleEl.setAttribute('title', conversation.title);
      content.createDiv({
        cls: 'claudian-history-item-date',
        text: sessionStatusText(
          conversationStatus,
          options.sort === 'created' ? conversation.createdAt : conversation.lastActivityAt,
          options.showOpenStateLabels ?? true,
        ),
      });
    }

    if (isSelectable) {
      this.#attachConversationOpening(content, conversation.id, options);
    }

    if (canMultiSelect(options)) {
      this.selection.attach(item, conversation.id);
    }
    if (this.#canDrag(options)) {
      this.drag.attachSource(item, () => this.#draggedConversationIds(conversation.id));
    }

    if (!options.isPicker) this.#attachRowActions(item, conversation, conversationStatus, options);

    if (sessionStatusKind) {
      this.#createSessionStatusIndicator(item, sessionStatusKind);
    }
    options.rendered.rows.push({ item, conversation, statusKey: this.#rowStatusKey(conversation, options) });
    return item;
  }

  /** Inline Archive captures which delegates are idle, even when search hides the fold. */
  #rowStatusKey(conversation: ConversationMeta, options: ListRenderOptions): string {
    const status = this.#renderStatus(conversation, options);
    const delegates = options.delegatesByRoot.get(conversation.id);
    return JSON.stringify([
      status.openState,
      status.isRunning,
      status.attention ?? null,
      status.location ?? null,
      status.tabIndex ?? null,
      delegates?.map(child => this.#renderStatus(child, options).isRunning),
    ]);
  }

  /** A row's context menu and inline buttons. */
  #attachRowActions(
    item: HTMLElement,
    conversation: ConversationMeta,
    conversationStatus: HistoryConversationStatus,
    options: ListRenderOptions,
  ): void {
    const row = (menuStatus?: HistoryConversationStatus): SessionRow => {
      const status = menuStatus ?? conversationStatus;
      return {
        conversation,
        status,
        attention: canShowAttention(options) ? status.attention ?? null : null,
        beginRename: () => this.#beginRename(item, conversation, options),
        folded: options.delegatesByRoot.get(conversation.id)?.map(child => ({
          id: child.id,
          isRunning: (menuStatus ? this.#statusOf(child, options) : this.#renderStatus(child, options)).isRunning,
        })),
      };
    };

    // A right-press must not focus the row: Obsidian returns focus there when Esc closes the menu, and focus
    // arriving by key draws the focus ring.
    item.addEventListener('mousedown', (event) => {
      if (event.button === 2) event.preventDefault();
    });
    item.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.selection.isPartOfMultiple(conversation.id)) {
        this.actions.selectionMenu(
          options,
          candidate => this.#statusOf(candidate, options).isRunning,
          item,
        ).showAtMouseEvent(event);
        return;
      }
      this.selection.clear();
      // The menu reflects the session's status when it opens, not when the row rendered.
      const menuStatus = this.#lookUpStatus(conversation.id, conversationStatus.openState === 'current' ? 'current' : 'closed', options);
      this.actions.rowMenu(row(menuStatus), options, item).showAtMouseEvent(event);
    });

    const actionsEl = item.createDiv({ cls: 'claudian-history-item-actions' });
    this.#renderTitleGenerationAction(actionsEl, conversation);
    this.actions.renderRowButtons(actionsEl, row(), options);
  }

  /**
   * Show combined status for all delegates when collapsed. Open and close the single group
   * in place to preserve keyboard focus.
   */
  #renderDelegateFold(
    list: HTMLElement,
    parent: ConversationMeta,
    children: readonly ConversationMeta[],
    options: ListRenderOptions,
  ): void {
    const key = lineageFoldKey(parent.id);
    const presentStatus = (): { kind: SessionStatusKind | null; repeatsParent: boolean; isCollapsed: boolean } => {
      const statuses = children.map(child => this.#renderStatus(child, options));
      // The current session is never hidden in a fold unless the user closed it.
      const holdsCurrent = statuses.some(status => status.openState === 'current');
      const kind = groupIndicatorKind(statuses, options);
      return {
        kind,
        // The original chat's row already shows this status, so its count stays instead of a second icon.
        repeatsParent: !options.isPicker && kind !== null
          && kind === sessionIndicatorKind(this.#renderStatus(parent, options), options),
        isCollapsed: options.isGroupCollapsed?.(key, !holdsCurrent) ?? false,
      };
    };
    const initial = presentStatus();
    const { kind: statusKind, repeatsParent } = initial;
    let isCollapsed = initial.isCollapsed;
    const toggle = list.createEl('button', {
      cls: 'claudian-session-children-toggle',
      attr: { type: 'button' },
    });
    options.rendered.aggregates.push({
      isStale: () => {
        const current = presentStatus();
        return current.kind !== statusKind
          || current.repeatsParent !== repeatsParent
          || current.isCollapsed !== isCollapsed;
      },
    });
    const sign = toggle.createSpan({ cls: 'claudian-session-children-sign', attr: { 'aria-hidden': 'true' } });
    setIcon(sign, options.isPicker ? 'corner-down-right' : 'chevron-right');
    const label = lineageCount('agents', children.length);
    let count: HTMLElement | null = null;
    if (options.isPicker) {
      toggle.createSpan({ cls: 'claudian-session-children-label', text: label });
    } else {
      toggle.setAttribute('aria-label', label);
      toggle.setAttribute('data-toggle-key', key);
      count = toggle.createSpan({
        cls: 'claudian-session-children-count', text: String(children.length), attr: { 'aria-hidden': 'true' },
      });
    }
    const statusIndicator = statusKind === null || repeatsParent
      ? null
      : this.#createSessionStatusIndicator(toggle, statusKind, true, isCollapsed);
    let childList: HTMLElement | null = null;

    const present = (): void => {
      toggle.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
      if (count) {
        const showsStatus = isCollapsed && statusIndicator !== null;
        sign.toggleClass('claudian-hidden', showsStatus);
        count.toggleClass('claudian-hidden', showsStatus);
        toggle.setAttribute('aria-description', [
          parent.title,
          isCollapsed && statusKind ? indicatorPresentation(statusKind).label : '',
        ].filter(Boolean).join(' · '));
      }
      statusIndicator?.toggleClass(
        statusKind === 'running'
          ? 'claudian-session-group-running-indicator--visible'
          : 'claudian-session-group-status-indicator--visible',
        isCollapsed,
      );
      if (isCollapsed) {
        childList?.remove();
        childList = null;
        return;
      }
      if (childList) return;
      childList = (toggle.ownerDocument.win as typeof window).createDiv({ cls: 'claudian-session-children' });
      (options.isPicker ? toggle : list).after(childList);
      for (const child of children) {
        this.#createConversationItem(childList, child, options);
      }
    };
    present();
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      isCollapsed = !isCollapsed;
      present();
      options.onGroupCollapseChange?.(key, isCollapsed);
    });
  }

  /** When search unfolds delegates, each belongs to its own visible section and date range. */
  #sectionMembers(section: SessionListSection, options: ListRenderOptions): readonly ConversationMeta[] {
    return options.showLineageFolds ? this.#withDelegates(section.conversations, options) : section.conversations;
  }

  /** A linked note can already include some of the same delegates as their parent. Visit each once. */
  #withDelegates(
    conversations: readonly ConversationMeta[],
    options: ListRenderOptions,
  ): readonly ConversationMeta[] {
    if (!options.delegatesByRoot.size) return conversations;
    const members = new Set(conversations);
    for (const session of conversations) {
      for (const child of options.delegatesByRoot.get(session.id) ?? []) members.add(child);
    }
    return [...members];
  }

  /** Drag and drop places sessions in the persistent sidebar's active view only. */
  #canDrag(options: HistoryRenderOptions): boolean {
    return options.sessionActionMode === 'active' && options.scrollLayout === 'sections';
  }

  /** A selected row drags the whole multi-selection of active sessions; any other row drags itself. */
  #draggedConversationIds(conversationId: string): readonly string[] {
    if (!this.selection.isPartOfMultiple(conversationId)) return [conversationId];
    return this.deps.plugin.getConversationList()
      .filter(conversation => !conversation.isArchived && this.selection.has(conversation.id))
      .map(conversation => conversation.id);
  }

  #attachConversationOpening(
    content: HTMLElement,
    conversationId: string,
    options: HistoryRenderOptions,
  ): void {
    const failureMessage = 'Failed to load conversation';
    const selectConversation = (): void => {
      runSessionAction(() => options.onSelectConversation(conversationId), failureMessage);
    };
    const openInNewTab = (): void => {
      runSessionAction(
        () => options.onOpenConversationInNewTab?.(conversationId, true),
        failureMessage,
      );
    };
    content.setAttribute('tabindex', '0');
    content.setAttribute('role', 'button');
    content.addEventListener('keydown', (event) => {
      if (event.target !== content || (event.key !== 'Enter' && event.key !== ' ')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      selectConversation();
    });

    content.addEventListener('click', (event) => {
      event.stopPropagation();
      if (isNewTabModifierClick(event) && options.onOpenConversationInNewTab) {
        event.preventDefault();
        openInNewTab();
        return;
      }

      selectConversation();
    });

    if (options.onOpenConversationInNewTab) {
      content.addEventListener('auxclick', (event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        openInNewTab();
      });
    }
  }

  #renderTitleGenerationAction(actionsEl: HTMLElement, conversation: ConversationMeta): void {
    if (conversation.titleGenerationStatus === 'pending') {
      const loadingEl = actionsEl.createSpan({
        cls: 'claudian-action-btn claudian-action-loading',
      });
      setIcon(loadingEl, 'loader-2');
      loadingEl.setAttribute('aria-label', t('chat.titleGeneration.pending'));
      return;
    }
    if (
      !this.deps.plugin.settings.enableAutoTitleGeneration
      || (conversation.titleGenerationStatus && conversation.titleGenerationStatus !== 'failed')
    ) {
      return;
    }
    const regenerateBtn = actionsEl.createEl('button', {
      cls: 'claudian-action-btn',
      attr: { type: 'button' },
    });
    setIcon(regenerateBtn, 'refresh-cw');
    regenerateBtn.setAttribute('aria-label', conversation.titleGenerationStatus === 'failed'
      ? t('chat.titleGeneration.regenerate') : t('chat.titleGeneration.generate'));
    regenerateBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      runSessionAction(
        () => this.titles.regenerate(conversation.id),
        t('chat.titleGeneration.failed'),
      );
    });
  }

  #createSessionStatusIndicator(
    parent: HTMLElement,
    kind: SessionStatusKind,
    isGroup = false,
    isVisible = true,
  ): HTMLElement {
    const isRunning = kind === 'running';
    const indicator = parent.createSpan({
      cls: isRunning
        ? [
            isGroup
              ? 'claudian-session-group-running-indicator'
              : 'claudian-session-running-indicator',
            isGroup && isVisible
              ? 'claudian-session-group-running-indicator--visible'
              : '',
          ].filter(Boolean).join(' ')
        : [
            'claudian-session-status-indicator',
            `claudian-session-status-indicator--${kind}`,
            isGroup ? 'claudian-session-group-status-indicator' : '',
            isGroup && isVisible
              ? 'claudian-session-group-status-indicator--visible'
              : '',
          ].filter(Boolean).join(' '),
    });
    const { icon, label } = indicatorPresentation(kind);
    if (icon) setIcon(indicator, icon);
    // A named image: a role-less span may not carry an accessible name.
    indicator.setAttribute('role', 'img');
    indicator.setAttribute('aria-label', label);
    return indicator;
  }

  /**
   * The status a render presents, looked up once per session for the whole render. Menus and actions that run
   * later read the live status through `#statusOf` instead.
   */
  #renderStatus(conversation: ConversationMeta, options: ListRenderOptions): HistoryConversationStatus {
    const { statuses } = options.rendered;
    let status = statuses.get(conversation.id);
    if (!status) {
      status = this.#statusOf(conversation, options);
      statuses.set(conversation.id, status);
    }
    return status;
  }

  #statusOf(
    conversation: ConversationMeta,
    options: HistoryRenderOptions,
  ): HistoryConversationStatus {
    return this.#lookUpStatus(
      conversation.id,
      conversation.id === this.deps.getCurrentConversationId() ? 'current' : 'closed',
      options,
    );
  }

  #lookUpStatus(
    conversationId: string,
    fallbackOpenState: HistoryConversationOpenState,
    options: HistoryRenderOptions,
  ): HistoryConversationStatus {
    return options.getConversationStatus?.(conversationId) ?? {
      openState: options.getConversationOpenState?.(conversationId) ?? fallbackOpenState,
      isRunning: false,
    };
  }

  #renderRecencyDivider(
    list: HTMLElement,
    section: SessionListSection,
    options: ListRenderOptions,
  ): void {
    const divider = list.createDiv({ cls: 'claudian-session-recency-divider' });
    divider.createSpan({ cls: 'claudian-session-recency-divider-label', text: section.label });
    const buildMenu = this.actions.groupMenu(
      { conversations: this.#sectionMembers(section, options) },
      options,
      conversation => this.#statusOf(conversation, options).isRunning,
    );
    if (!buildMenu) return;

    // A native button keeps the group actions reachable by keyboard; right-click stays a shortcut.
    const actionsButton = divider.createEl('button', {
      cls: 'claudian-session-recency-divider-action',
      attr: { type: 'button', 'aria-label': t('chat.projects.actionsFor', { name: section.label ?? '' }), 'aria-haspopup': 'menu' },
    });
    setIcon(actionsButton, 'more-horizontal');
    actionsButton.addEventListener('click', event => event.stopPropagation());
    bindMenuToggle(actionsButton, () => {
      const menu = buildMenu();
      showMenuAt(menu, actionsButton);
      return menu;
    });
    this.#openMenuOnContextMenu(divider, buildMenu);
  }

  #beginRename(
    item: HTMLElement,
    conversation: ConversationMeta,
    options: HistoryRenderOptions,
  ): void {
    const beginRename = (targetItem: HTMLElement): void => {
      this.inlineRename.begin(targetItem, {
        currentTitle: conversation.title,
        rename: title => this.deps.plugin.renameConversation(conversation.id, title),
        onFinished: () => options.onRerender(),
      });
      // Focusing the editor opened it before the rename was active.
      this.metadataPopover.closeFor(targetItem);
    };
    if (options.onRequestInlineRename) {
      options.onRequestInlineRename({
        beginRename,
        conversationId: conversation.id,
      });
      return;
    }

    beginRename(item);
  }
}
