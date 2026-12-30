import { setIcon } from 'obsidian';

import type { ProjectReader } from '@/core/types';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import type { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import { applyProjectColor, projectColorClasses } from '@/features/chat/projects/projectColor';
import { DEFAULT_PROJECT_ICON, projectIconId } from '@/features/chat/projects/projectIcon';
import { projectsForPicker } from '@/features/chat/projects/projectOrder';
import type { ContextPopover, ContextPopoverOptions } from '@/features/chat/utils/ContextPopover';
import { runSessionAction } from '@/features/chat/utils/runSessionAction';
import { t } from '@/i18n/i18n';

export interface ChatProjectButtonDeps {
  readonly projects: Pick<ProjectReader, 'get' | 'list'>;
  readonly lifecycle: Pick<ConversationLifecycle, 'setPlacement'>;
  /** The chat's conversation or blank draft, which owns what the button shows. */
  readonly conversation: Pick<ConversationController, 'context' | 'selectProject' | 'retryPendingContext'>;
  getConversationId(): string | null;
  togglePopover(options: ContextPopoverOptions): ContextPopover | null;
}

/** Names the chat's project, or No project, and chooses another. A draft changes its seed; a started chat moves. */
export class ChatProjectButton {
  readonly el: HTMLButtonElement;
  readonly #iconEl: HTMLElement;
  readonly #labelEl: HTMLElement;

  constructor(parentEl: HTMLElement, private readonly deps: ChatProjectButtonDeps) {
    this.el = parentEl.createEl('button', {
      cls: 'claudian-chat-project', attr: { type: 'button', 'aria-haspopup': 'menu' },
    });
    this.#iconEl = this.el.createSpan({ cls: 'claudian-chat-project-icon', attr: { 'aria-hidden': 'true' } });
    this.#labelEl = this.el.createSpan({ cls: 'claudian-chat-project-label' });
    this.el.addEventListener('click', () => { void this.#toggleMenu(); });
    this.refresh();
  }

  refresh(): void {
    const { projectId, phase } = this.deps.conversation.context;
    const project = this.deps.projects.get(projectId);
    const label = phase === 'pending' ? t('chat.projects.unavailable') : project?.name ?? t('chat.projects.noProject');
    this.#labelEl.setText(label);
    this.el.setAttribute('aria-label', t('chat.projects.chipLabel', { name: label }));
    this.el.toggleClass('claudian-chat-project--none', !project);
    applyProjectColor(this.el, project?.color);
    this.#iconEl.empty();
    setIcon(this.#iconEl, project ? projectIconId(project) : DEFAULT_PROJECT_ICON);
    // The first turn has captured the draft's project and is creating the session with it.
    this.el.disabled = phase === 'frozen';
  }

  async #toggleMenu(): Promise<void> {
    const { projects, conversation } = this.deps;
    if (conversation.context.phase === 'pending') {
      this.el.focus({ preventScroll: true });
      if (!await conversation.retryPendingContext() || this.el.ownerDocument.activeElement !== this.el) return;
    }
    const popover = this.deps.togglePopover({
      role: 'menu', label: t('chat.projects.header'), cls: 'claudian-chat-project-picker', anchor: () => this.el,
    });
    if (!popover) return;
    const currentId = projects.get(conversation.context.projectId)?.id ?? null;
    const choices = [...projectsForPicker(projects.list()), null];
    let selected: HTMLButtonElement | undefined;
    const items = choices.map(project => {
      const id = project?.id ?? null;
      const checked = id === currentId;
      const item = popover.el.createEl('button', {
        cls: ['claudian-context-popover-item', ...projectColorClasses(project?.color)],
        attr: { type: 'button', role: 'menuitemradio', tabindex: '-1', 'aria-checked': String(checked) },
      });
      const icon = item.createSpan({ cls: 'claudian-context-popover-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(icon, project ? projectIconId(project) : DEFAULT_PROJECT_ICON);
      item.createSpan({ cls: 'claudian-context-popover-label', text: project?.name ?? t('chat.projects.noProject') });
      if (checked) {
        selected = item;
        setIcon(item.createSpan({ cls: 'claudian-context-popover-check', attr: { 'aria-hidden': 'true' } }), 'check');
      }
      item.addEventListener('click', () => {
        popover.close(true);
        this.#choose(id);
      });
      return item;
    });
    popover.showMenu(items, selected);
  }

  /** Read when chosen: the draft may have become a session while the menu was open. */
  #choose(projectId: string | null): void {
    const conversationId = this.deps.getConversationId();
    if (conversationId) {
      runSessionAction(
        () => this.deps.lifecycle.setPlacement([conversationId], { projectId }), t('chat.projects.errors.move'),
      );
    } else {
      this.deps.conversation.selectProject(projectId);
    }
  }
}
