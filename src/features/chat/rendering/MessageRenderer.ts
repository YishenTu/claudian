import { type Component, Notice } from 'obsidian';

import { extractMailPrompt, getUserDisplayText } from '@/core/prompt/promptContext';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { DEFAULT_CHAT_PROVIDER_ID, type ProviderCapabilities, type ProviderSubagentLifecycleAdapter } from '@/core/providers/types';
import type { ChatMessage, ImageAttachment, SubagentInfo, ToolCallInfo } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import { renderCitationGroup } from '@/features/chat/rendering/CitationRenderer';
import { playEntrance } from '@/features/chat/rendering/contentMotion';
import { renderMailQuote } from '@/features/chat/rendering/MailQuote';
import { MarkdownContentRenderer, type RenderContentOptions } from '@/features/chat/rendering/markdown/MarkdownContentRenderer';
import { getImagePreview } from '@/features/chat/rendering/markdown/previewableImages';
import { registerMathCopyHandler } from '@/features/chat/rendering/markdown/renderedMath';
import { type MessageActionCallbacks, MessageActions } from '@/features/chat/rendering/MessageActions';
import { getResponseSegments } from '@/features/chat/rendering/NotificationBoundaries';
import { ResponseFinalizer } from '@/features/chat/rendering/ResponseFinalizer';
import {
  appendInterruptLabel,
  createResponseReportBlock,
  createResponseTextBlock,
  endsResponse,
  isConsumedInterruptMarker,
  isFoldedByLaterInterrupt,
  isInterruptedResponse,
  isInterruptMarker,
  markResponseElement,
  renderStopHook,
  type ResponseReport,
} from '@/features/chat/rendering/ResponseLayout';
import { createSessionLink, registerSessionLinkHandler } from '@/features/chat/rendering/sessionLinks';
import { renderAgentToolCard } from '@/features/chat/rendering/subagents/AgentToolCard';
import { resolveStoredTaskSubagent } from '@/features/chat/rendering/subagents/storedTaskSubagent';
import { resolveSubagentAdapter } from '@/features/chat/rendering/subagents/subagentAdapterResolution';
import { renderStoredThinkingBlock } from '@/features/chat/rendering/ThinkingBlockRenderer';
import { updateToolCallResult } from '@/features/chat/rendering/tools/ToolCallRenderer';
import { isSilentWriteStdinTool, renderToolCard } from '@/features/chat/rendering/tools/toolCardDispatch';
import { TranscriptFollow } from '@/features/chat/rendering/TranscriptFollow';
import { createWelcomeElement } from '@/features/chat/rendering/WelcomeRenderer';
import { type ConversationDirectoryEntry, formatConversationDirectoryTitle, getRenderedConversationDirectory } from '@/features/chat/utils/conversationDirectoryTitle';
import { t } from '@/i18n/i18n';
import { imageAttachmentPreview, ImagePreviewModal, type ImagePreviewSource } from '@/shared/modals/ImagePreviewModal';
import { registerFileLinkHandler } from '@/utils/fileLink';


function isHiddenPrompt(msg: ChatMessage): boolean {
  return msg.role === 'user' && msg.displayContent === '' && !msg.images?.length;
}

/** Rendering hooks reconnect live tool cards to their session owners. */
export interface LiveTranscriptOptions {
  isResponseOpen(messageId: string): boolean;
  /** Settled messages reconnect only subagents whose owner still applies provider updates. */
  isSubagentTracked(toolId: string): boolean;
  onToolRendered(tool: ToolCallInfo, view: ReturnType<typeof renderToolCard>): void;
  renderSubagent(parent: HTMLElement, info: SubagentInfo): void;
  reservePendingSubagent(parent: HTMLElement, toolId: string): boolean;
}

/** Open response segments use live cards; settled messages keep the stored rendering. */
interface MessageLiveScope {
  options: LiveTranscriptOptions;
  open: boolean;
}

/** Messages a transcript renders at once, counted back from its end; earlier ones render on request. */
const RENDER_WINDOW = 40;

/** Where the reader is: the first message showing at the top, and its offset from the viewport top. */
export interface ReadingAnchor {
  readonly messageId: string;
  readonly offset: number;
}

/** Messages before `start` are not rendered yet; `messages` is the transcript the window was cut from. */
interface StoredText {
  markdown: string;
  /** The source the copy button copies. */
  copy: string;
}

/**
 * Work shared by one stored range render: text held until a collapsed disclosure claims it,
 * and each message's spawn index, valid because the range's messages do not change meanwhile.
 */
interface StoredRenderPass {
  text: Map<HTMLElement, StoredText>;
  spawnIds: Map<ChatMessage, Map<ProviderSubagentLifecycleAdapter, Map<string, string>>>;
}

interface EarlierMessages {
  readonly messages: ChatMessage[];
  readonly live?: LiveTranscriptOptions;
  readonly control: HTMLElement;
  start: number;
}

/**
 * The window's first message at or before `index`: a prompt, so every response it renders is
 * whole. A bare interrupt marker belongs to the response before it and never starts a window.
 */
function findWindowStart(messages: ChatMessage[], index: number): number {
  for (let i = index; i > 0; i--) {
    if (messages[i].role === 'user' && !isInterruptMarker(messages[i])) return i;
  }
  return 0;
}

/**
 * Renders a tab's transcript: live and replayed messages, assistant content
 * blocks and stored tool/subagent cards. Markdown scopes, message actions and
 * response finalization each belong to their own collaborator; this class keeps
 * the message-id index and forwards removed DOM to those owners.
 */
/** Transcript rendering lent to a surface outside the transcript. */
export interface ContentSurface {
  renderMarkdown(el: HTMLElement, markdown: string): void;
  /** Releases renders at or inside `el` before it is emptied or removed. */
  release(el: HTMLElement): void;
  dispose(): void;
}

export class MessageRenderer {
  private readonly app: ChatSessionHost['app'];
  private readonly plugin: ChatSessionHost;
  private readonly messagesEl: HTMLElement;
  private readonly getCapabilities: () => ProviderCapabilities;
  private readonly messageEls = new Map<string, HTMLElement>();
  private removeFileLinkHandler: () => void;
  private removeSessionLinkHandler: () => void;
  private removeMathCopyHandler: () => void;
  readonly #openConversation: ((conversationId: string) => Promise<void>) | undefined;
  private readonly imagePreviewModal = new ImagePreviewModal();
  readonly #component: Component;
  private readonly contentObserver?: MutationObserver;
  /** Whether this presentation follows its latest content; main and side chat share it. */
  readonly follow: TranscriptFollow;
  readonly #markdown: MarkdownContentRenderer;
  readonly #actions: MessageActions;
  readonly #finalizer: ResponseFinalizer;
  #earlier: EarlierMessages | null = null;
  /** The stored transcript range rendering now; its messages stay unchanged until it ends. */
  #pass: StoredRenderPass | null = null;

  updateQuestionTool(tool: ToolCallInfo): void {
    for (const element of this.messagesEl.querySelectorAll<HTMLElement>('[data-tool-id]')) {
      if (element.dataset.toolId === tool.id) {
        updateToolCallResult(element, tool);
      }
    }
  }

  constructor(
    plugin: ChatSessionHost,
    component: Component,
    messagesEl: HTMLElement,
    rewindCallback?: MessageActionCallbacks['rewind'],
    forkCallback?: MessageActionCallbacks['fork'],
    getCapabilities?: () => ProviderCapabilities,
    branchActions?: MessageActionCallbacks['branches'],
    /** Opens a session from a transcript link; omitted where the presentation cannot navigate. */
    openConversation?: (conversationId: string) => Promise<void>,
    toggleDirectory?: MessageActionCallbacks['toggleDirectory'],
  ) {
    this.app = plugin.app;
    this.#component = component;
    this.#openConversation = openConversation;
    this.plugin = plugin;
    this.messagesEl = messagesEl;
    this.follow = new TranscriptFollow(messagesEl, () => plugin.settings.autoScrollMode);
    this.getCapabilities = getCapabilities ?? (() => ({
      providerId: DEFAULT_CHAT_PROVIDER_ID,
      supportsNativeHistory: false,
      supportsEphemeralSessions: false,
      supportsFork: false,
      supportsProviderCommands: false,
      supportsImageAttachments: false,
      supportsTurnSteer: false,
      reasoningControl: 'none' as const,
    }));
    this.#markdown = new MarkdownContentRenderer(this.app, component, messagesEl, () => this.plugin.settings);
    this.#actions = new MessageActions(messagesEl, this.getCapabilities, {
      rewind: rewindCallback,
      fork: forkCallback,
      branches: branchActions,
      toggleDirectory,
    }, () => this.#earlier !== null);
    this.#finalizer = new ResponseFinalizer(
      id => this.findMessageEl(id),
      (el, markdown) => this.renderContent(el, markdown),
      folded => this.#claimFoldedText(folded),
    );

    this.messagesEl.addEventListener('click', this.#onEmbeddedImageClick);
    // Register delegated click handler for file links
    this.removeFileLinkHandler = registerFileLinkHandler(this.app, this.messagesEl);
    // Live tool cards render into the same container, so one delegated handler covers both paths.
    this.removeSessionLinkHandler = registerSessionLinkHandler(this.messagesEl, id => { void this.#openSession(id); }, id => {
      const summary = this.plugin.getConversationSummary(id);
      return summary ? { title: summary.title || undefined, providerId: summary.providerId } : null;
    });
    this.removeMathCopyHandler = registerMathCopyHandler(this.messagesEl);

    // Controllers also clear message DOM directly, and Obsidian loads vault image embeds after a
    // Markdown render settles. Inspect only removed and added subtrees, rather than scanning every
    // retained message on each streaming mutation.
    const Observer = messagesEl.ownerDocument?.defaultView?.MutationObserver;
    if (Observer) {
      this.contentObserver = new Observer(records => {
        const releaseRemoved = (el: HTMLElement) => {
          const id = el.dataset.messageId;
          if (id && this.messageEls.get(id) === el && !this.messagesEl.contains(el)) {
            this.messageEls.delete(id);
            this.#actions.forget(id);
          }
        };
        for (const record of records) {
          for (const node of record.removedNodes) {
            if (node.nodeType !== 1) continue;
            const el = node as HTMLElement;
            if (this.messagesEl.contains(el)) continue;
            releaseRemoved(el);
            if (el.firstElementChild) el.querySelectorAll<HTMLElement>('[data-message-id]').forEach(releaseRemoved);
            this.#markdown.releaseRemoved(el);
          }
          for (const node of record.addedNodes) {
            if (node.nodeType === 1) this.#markdown.prepareAdded(node as Element);
          }
        }
      });
      this.contentObserver.observe(messagesEl, { childList: true, subtree: true });
    }
  }

  dispose(): void {
    if (this.#markdown.isDisposed) return;
    this.follow.dispose();
    this.contentObserver?.disconnect();
    this.#markdown.dispose();
    this.imagePreviewModal.close();
    this.messagesEl.removeEventListener('click', this.#onEmbeddedImageClick);
    this.removeFileLinkHandler();
    this.removeFileLinkHandler = () => {};
    this.removeSessionLinkHandler();
    this.removeSessionLinkHandler = () => {};
    this.removeMathCopyHandler();
    this.removeMathCopyHandler = () => {};
    this.#actions.clear();
    this.messageEls.clear();
    this.#earlier = null;
  }

  /** Session links may outlive their session; a missing one is reported rather than opened. */
  async #openSession(conversationId: string): Promise<void> {
    try {
      const open = this.#openConversation;
      if (!open) {
        new Notice(t('chat.sessionTools.openUnavailable'));
        return;
      }
      await this.plugin.ensureConversationMetadataLoaded([conversationId]);
      if (!this.plugin.getConversationSummary(conversationId)) {
        new Notice(t('chat.sessionTools.sessionMissing'));
        return;
      }
      await open(conversationId);
    } catch (error) {
      new Notice(t('chat.sessionTools.openFailed', { message: error instanceof Error ? error.message : String(error) }));
    }
  }

  #resolveSubagentAdapter(toolName?: string) {
    return resolveSubagentAdapter(this.getCapabilities().providerId, toolName);
  }

  // ============================================
  // Message Rendering
  // ============================================

  /** A sent prompt begins with its attachments, if any, above the text bubble. */
  addPrompt(msg: ChatMessage, kind: 'send' | 'steer' = 'send'): void {
    if (isHiddenPrompt(msg)) {
      // Hidden answers start at the reply only when they open a new turn.
      if (kind === 'send') this.follow.reveal();
      return;
    }
    const prompt = this.#renderUserMessage(msg, { live: true });
    if (prompt) this.follow.reveal(prompt);
  }

  /** Background messages can arrive between a send and its requested response. */
  addReply(msg: ChatMessage): HTMLElement {
    const element = this.addMessage(msg);
    this.follow.bindReply(element);
    return element;
  }

  /**
   * Adds a new message to the chat during streaming, following it only for a reader at the bottom.
   * Returns the message element for content updates.
   */
  addMessage(msg: ChatMessage, afterMessageId?: string): HTMLElement {
    if (isHiddenPrompt(msg)) return this.messagesEl;
    const followArrival = this.follow.holdArrival();
    if (afterMessageId !== undefined) this.#revealThrough(afterMessageId);
    const previous = this.messagesEl.lastChild;
    let element: HTMLElement;
    if (msg.role === 'user') {
      element = this.#renderUserMessage(msg, { live: true })?.end ?? this.messagesEl;
    } else {
      const { msgEl } = this.#createMessageEl(msg);
      this.#actions.appendTimestamp(msgEl, msg.completedAt);
      element = msgEl;
    }
    const anchor = afterMessageId === undefined ? null : this.findMessageEl(afterMessageId);
    if (anchor) {
      // A user message may render both an image group and a text bubble.
      const added: ChildNode[] = [];
      for (let node = previous ? previous.nextSibling : this.messagesEl.firstChild; node; node = node.nextSibling) added.push(node);
      anchor.after(...added);
    }
    followArrival();
    return element;
  }

  getMessageContentEl(messageId: string): HTMLElement | null {
    return this.findMessageEl(messageId)?.querySelector<HTMLElement>('.claudian-message-content') ?? null;
  }

  removeMessage(messageId: string): void {
    this.#forgetEarlier(messageId);
    this.messagesEl.querySelector(`[data-user-message-id="${messageId}"]`)?.remove();
    const msgEl = this.findMessageEl(messageId);
    if (!msgEl) {
      return;
    }

    this.#markdown.release(msgEl);
    msgEl.remove();
    this.#actions.forget(messageId);
    this.messageEls.delete(messageId);
  }

  /**
   * Renders a transcript for conversation load/switch: its latest messages, below a control
   * that renders earlier ones on request.
   * @param messages Array of messages to render
   * @param getGreeting Function to get greeting text
   * @returns The newly created welcome element
   */
  renderMessages(
    messages: ChatMessage[],
    getGreeting: () => string,
    live?: LiveTranscriptOptions,
  ): HTMLElement {
    this.#markdown.release();
    this.messagesEl.empty();
    this.#actions.clear();
    this.messageEls.clear();
    this.#earlier = null;

    // Recreate welcome element after clearing
    const newWelcomeEl = createWelcomeElement(this.messagesEl, getGreeting());
    const start = findWindowStart(messages, messages.length - RENDER_WINDOW);
    if (start > 0) {
      // A copy, so later appends cannot shift the window; `removeMessage` keeps it in sync.
      this.#earlier = { messages: messages.slice(), live, control: this.#createEarlierControl(), start };
    }
    this.#renderRange(messages, start, messages.length, live);

    this.follow.land();
    return newWelcomeEl;
  }

  /** Renders the window's earlier messages above it, the next block or all, keeping the reading position. */
  revealEarlierMessages(all = false): void {
    const earlier = this.#earlier;
    if (earlier) this.#revealFrom(all ? 0 : findWindowStart(earlier.messages, earlier.start - RENDER_WINDOW));
  }

  /** Lists the transcript's prompts without materializing the earlier message bodies. */
  getDirectoryEntries(): ConversationDirectoryEntry[] {
    const entries: ConversationDirectoryEntry[] = [];
    const earlier = this.#earlier;
    if (earlier) {
      for (let index = 0; index < earlier.start; index += 1) {
        const message = earlier.messages[index];
        if (message.role !== 'user' || isInterruptMarker(message)) continue;
        const title = formatConversationDirectoryTitle(getUserDisplayText(message));
        if (title) entries.push({ title, reveal: () => {
          this.#revealThrough(message.id);
          return this.findMessageEl(message.id);
        } });
      }
    }
    return entries.concat(getRenderedConversationDirectory(this.messagesEl));
  }

  #revealFrom(start: number): void {
    const earlier = this.#earlier;
    if (!earlier || start >= earlier.start || this.#markdown.isDisposed) return;
    const { messages, live, control } = earlier;
    const end = earlier.start;
    const firstPromptId = this.messagesEl.querySelector<HTMLElement>('[data-role="user"]')?.dataset.messageId;
    const fromBottom = this.messagesEl.scrollHeight - this.messagesEl.scrollTop;
    const last = this.messagesEl.lastChild;
    this.#renderRange(messages, start, end, live);
    const added: ChildNode[] = [];
    for (let node = last ? last.nextSibling : null; node; node = node.nextSibling) added.push(node);
    control.after(...added);
    earlier.start = start;
    if (start === 0) {
      this.#earlier = null;
      // Keep keyboard focus in the transcript when its focused control goes away.
      if (control.contains(control.ownerDocument.activeElement)) {
        if (!this.messagesEl.hasAttribute('tabindex')) this.messagesEl.tabIndex = -1;
        this.messagesEl.focus({ preventScroll: true });
      }
      control.remove();
    }
    // Only the transcript's first prompt lacks branch controls; the old and new first prompts change role.
    const newFirstPromptId = this.messagesEl.querySelector<HTMLElement>('[data-role="user"]')?.dataset.messageId;
    this.#actions.refreshBranchButtons(messages.filter(message => message.id === firstPromptId || message.id === newFirstPromptId));
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight - fromBottom;
  }

  /** The reading position by message, which survives rerendering and messages added below it. */
  captureReadingAnchor(): ReadingAnchor | null {
    if (this.messagesEl.clientHeight === 0) return null;
    const top = this.messagesEl.getBoundingClientRect().top;
    for (const child of Array.from(this.messagesEl.children) as HTMLElement[]) {
      const messageId = child.dataset.messageId;
      if (!messageId) continue;
      const rect = child.getBoundingClientRect();
      if (rect.bottom > top) return { messageId, offset: rect.top - top };
    }
    return null;
  }

  /** Renders the window down to the anchor's message if needed, then shows it where the reader left it. */
  restoreReadingAnchor(anchor: ReadingAnchor): void {
    if (this.messagesEl.clientHeight === 0) return;
    this.#revealThrough(anchor.messageId);
    const el = this.findMessageEl(anchor.messageId);
    if (!el) return;
    const offset = el.getBoundingClientRect().top - this.messagesEl.getBoundingClientRect().top;
    this.messagesEl.scrollTop += offset - anchor.offset;
    this.follow.keepReadingPosition();
  }

  /** A removed message must not come back when its earlier block is revealed. */
  #forgetEarlier(messageId: string): void {
    const earlier = this.#earlier;
    const index = earlier?.messages.findIndex(message => message.id === messageId) ?? -1;
    if (!earlier || index < 0) return;
    earlier.messages.splice(index, 1);
    if (index < earlier.start) earlier.start--;
  }

  /** Renders the window down to an unrendered earlier message, e.g. before inserting beside it. */
  #revealThrough(messageId: string): void {
    const earlier = this.#earlier;
    const index = earlier?.messages.findIndex(message => message.id === messageId) ?? -1;
    if (earlier && index >= 0) this.#revealFrom(findWindowStart(earlier.messages, index));
  }

  #createEarlierControl(): HTMLElement {
    const control = this.messagesEl.createDiv({ cls: 'claudian-earlier-messages' });
    const button = control.createEl('button', {
      cls: 'claudian-earlier-messages-btn', text: t('chat.showEarlierMessages'), attr: { type: 'button' },
    });
    button.addEventListener('click', () => this.revealEarlierMessages());
    return control;
  }

  #renderRange(messages: ChatMessage[], start: number, end: number, live?: LiveTranscriptOptions): void {
    const openIds = live ? new Set(messages.filter(message => live.isResponseOpen(message.id))
      .flatMap(message => getResponseSegments(message, messages).map(segment => segment.id))) : undefined;
    const pass: StoredRenderPass = { text: new Map(), spawnIds: new Map() };
    this.#pass = pass;
    try {
      for (let i = start; i < end; i++) {
        this.renderStoredMessage(messages[i], messages, i, live && { options: live, open: openIds?.has(messages[i].id) === true });
      }
    } finally {
      this.#pass = null;
      // Text a collapsed disclosure did not claim is visible now.
      for (const [textEl, text] of pass.text) this.#renderText(textEl, text);
    }
  }

  /**
   * Renders a stored text block. While a range renders, the block shows its plain source until the
   * range ends, so a collapsed disclosure folding it can render its Markdown on first expansion.
   */
  #renderStoredText(contentEl: HTMLElement, text: StoredText): void {
    const textEl = createResponseTextBlock(contentEl);
    if (this.#pass) {
      textEl.setText(text.copy);
      this.#pass.text.set(textEl, text);
    } else {
      void this.renderContent(textEl, text.markdown, { widgets: true });
    }
    this.addTextCopyButton(textEl, text.copy);
  }

  /** Renders held text, keeping the copy button the response layout left on it. */
  #renderText(textEl: HTMLElement, { markdown }: StoredText): void {
    const copyButton = textEl.querySelector(':scope > .claudian-text-copy-btn');
    void this.renderContent(textEl, markdown, { widgets: true });
    if (copyButton) textEl.append(copyButton);
  }

  /** Hands the held text inside `folded` to its disclosure, which renders it on first expansion. */
  #claimFoldedText(folded: readonly HTMLElement[]): (() => void) | undefined {
    const pending = this.#pass?.text;
    if (!pending?.size) return undefined;
    const claimed: Array<[HTMLElement, StoredText]> = [];
    const claim = (el: HTMLElement) => {
      const text = pending.get(el);
      if (!text) return;
      pending.delete(el);
      claimed.push([el, text]);
    };
    for (const el of folded) {
      claim(el);
      el.querySelectorAll<HTMLElement>('.claudian-text-block').forEach(claim);
    }
    if (claimed.length === 0) return undefined;
    return () => {
      for (const [textEl, text] of claimed) {
        if (!this.#markdown.isDisposed && this.messagesEl.contains(textEl)) this.#renderText(textEl, text);
      }
    };
  }

  renderStoredMessage(msg: ChatMessage, allMessages?: ChatMessage[], index?: number, scope?: MessageLiveScope): void {
    const open = !!scope && (scope.options.isResponseOpen(msg.id)
      || (msg.isAutomaticResponse === true && msg.completedAt === undefined && !this.#hasVisibleContent(msg)));
    const live = scope && { options: scope.options, open: scope.open || open };
    // Bare interrupt marker: user-role interrupts (Claude bracket markers) and
    // assistant-role interrupts without content (Codex aborted turns). The
    // interrupted response it ends already shows it inside its disclosure.
    if (isInterruptMarker(msg)) {
      const previous = allMessages?.[(index ?? 0) - 1];
      if (!previous || !isConsumedInterruptMarker(msg, allMessages ?? [], index)
        || !this.messageEls.get(previous.id)?.isConnected) this.#renderInterruptMessage();
      return;
    }

    if (msg.role === 'user') {
      if (!isHiddenPrompt(msg)) this.#renderUserMessage(msg, { live: false, allMessages, index });
      return;
    }
    const interrupted = isInterruptedResponse(msg, allMessages ?? [msg], index);
    // An interrupted reply whose output is all hidden still ends its turn's fold.
    if (msg.role === 'assistant' && !this.#hasVisibleContent(msg) && !open && !interrupted) {
      // A pre-output notification can leave an empty first segment that still
      // anchors its continuation's work disclosure when the transcript rerenders.
      const anchorsContinuation = allMessages?.some(message => message !== msg
        && getResponseSegments(message, allMessages).includes(msg));
      if (!anchorsContinuation) return;
    }

    const { msgEl, contentEl } = this.#createMessageEl(msg);
    if (msg.role === 'assistant') {
      this.#renderAssistantContent(msg, contentEl, live);
      if (msg.isInterrupt || interrupted) {
        this.appendInterruptIndicator(contentEl);
      }
    }

    this.#actions.appendTimestamp(msgEl, msg.completedAt);
    const next = index === undefined ? undefined : allMessages?.[index + 1];
    if (msg.role === 'assistant' && !open && !isFoldedByLaterInterrupt(msg, allMessages ?? [msg], index)
      && (next?.role !== 'assistant' || interrupted || endsResponse(msg, next))) {
      this.finalizeResponse(msg, allMessages ?? [msg], true, index);
    }
  }

  /**
   * Renders a prompt's images above its bubble, then the bubble unless it would
   * be empty and carry no branch controls. Returns the bubble when rendered.
   */
  #renderUserMessage(
    msg: ChatMessage,
    context: { live: true } | { live: false; allMessages?: ChatMessage[]; index?: number },
  ): { start: HTMLElement; end: HTMLElement } | null {
    const display = getUserDisplayText(msg);
    const mail = msg.sessionMessage ? null : extractMailPrompt(msg.content);
    const text = mail?.text ?? display;
    const imagesEl = msg.images?.length ? this.#renderMessageImages(msg.images) : null;
    if (imagesEl) {
      imagesEl.dataset.userMessageId = msg.id;
      if (!text) this.#actions.appendTimestamp(imagesEl, msg.timestamp);
    }
    if (!text && !this.#actions.branchesEnabled) {
      return imagesEl ? { start: imagesEl, end: imagesEl } : null;
    }

    const { msgEl, contentEl } = this.#createMessageEl(msg);
    if (msg.sessionMessage) {
      const { from, sessionId } = msg.sessionMessage;
      // Only the session name is the link; the label stays plain text beside it.
      const senderEl = contentEl.createDiv({ cls: 'claudian-session-message-sender' });
      senderEl.createSpan({ text: t('chat.sessionMessage.fromLabel') });
      createSessionLink(senderEl, { sessionId, text: from });
    }
    if (mail?.subject) contentEl.createDiv({ cls: 'claudian-session-message-sender', text: mail.subject });
    if (text) void this.renderContent(createResponseTextBlock(contentEl), text);
    if (mail?.quote) renderMailQuote(contentEl, mail.quote, (el, body) => void this.renderContent(el, body));
    this.#actions.decorateUserMessage(msgEl, msg, text, context.live ? undefined : context);
    // The bubble moves inside its message, whose position the follow logic is about to measure.
    if (context.live) playEntrance(contentEl, 8);
    return { start: imagesEl ?? msgEl, end: msgEl };
  }

  #createMessageEl(msg: ChatMessage): { msgEl: HTMLElement; contentEl: HTMLElement } {
    const msgEl = this.messagesEl.createDiv({
      cls: `claudian-message claudian-message-${msg.role}`,
      attr: {
        'data-message-id': msg.id,
        'data-role': msg.role,
      },
    });
    this.messageEls.set(msg.id, msgEl);
    const contentEl = msgEl.createDiv({ cls: 'claudian-message-content', attr: { dir: 'auto' } });
    return { msgEl, contentEl };
  }

  /** Reparents completed output without replacing live tool or Markdown elements. */
  finalizeResponse(msg: ChatMessage, messages: ChatMessage[], collapse = true, index?: number): void {
    const msgEl = this.findMessageEl(msg.id);
    const contentEl = msgEl?.querySelector<HTMLElement>('.claudian-message-content');
    if (!msgEl || !contentEl) return;
    const finalized = this.#finalizer.finalize(msgEl, contentEl, msg, messages, collapse, index);
    if (finalized === null) return;
    this.#actions.decorateResponse(msgEl, contentEl, msg, finalized.answer);
  }

  #hasVisibleContent(msg: ChatMessage): boolean {
    if (msg.content && msg.content.trim().length > 0) return true;
    if (msg.contentBlocks && msg.contentBlocks.length > 0) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'thinking' && block.content.trim().length > 0) return true;
        if (block.type === 'text' && block.content.trim().length > 0) return true;
        if (block.type === 'citations' && block.citations.entries.length > 0) return true;
        if (block.type === 'context_compacted') return true;
        if (block.type === 'task_notification') return true;
        if (block.type === 'stop_hook') return true;
        if (block.type === 'notice' || block.type === 'error') return true;
        if (block.type === 'subagent') return true;
        if (block.type === 'tool_use') {
          const toolCall = msg.toolCalls?.find(tc => tc.id === block.toolId);
          if (toolCall && this.#shouldRenderToolCall(toolCall, msg)) return true;
        }
      }
    }
    if (msg.toolCalls?.some(toolCall => this.#shouldRenderToolCall(toolCall, msg))) return true;
    return false;
  }

  #renderInterruptMessage(): void {
    const msgEl = this.messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    const contentEl = msgEl.createDiv({ cls: 'claudian-message-content', attr: { dir: 'auto' } });
    this.appendInterruptIndicator(contentEl);
  }

  appendInterruptIndicator(contentEl: HTMLElement): void {
    appendInterruptLabel(markResponseElement(contentEl.createDiv({ cls: 'claudian-text-block' }), 'interrupt'));
  }

  renderTaskNotification(contentEl: HTMLElement, content: string): void {
    this.#finalizer.renderTaskNotification(contentEl, content);
  }

  renderReport(contentEl: HTMLElement, report: ResponseReport): Promise<void> {
    return this.renderContent(createResponseReportBlock(contentEl, report), report.content);
  }

  /**
   * Renders assistant message content (content blocks or fallback).
   */
  #renderAssistantContent(msg: ChatMessage, contentEl: HTMLElement, live?: MessageLiveScope): void {
    if (msg.contentBlocks && msg.contentBlocks.length > 0) {
      const renderedToolIds = new Set<string>();
      for (const block of msg.contentBlocks) {
        if (block.type === 'thinking') {
          renderStoredThinkingBlock(
            contentEl,
            block.content,
            block.durationSeconds,
            (el, md) => this.renderContent(el, md)
          );
        } else if (block.type === 'text') {
          // Skip empty or whitespace-only text blocks to avoid extra gaps
          if (!block.content.trim()) {
            continue;
          }
          this.#renderStoredText(contentEl, {
            markdown: ProviderRegistry.prepareAssistantMarkdown(this.getCapabilities().providerId, block.content),
            copy: block.content,
          });
        } else if (block.type === 'citations') {
          renderCitationGroup(contentEl, block.citations);
        } else if (block.type === 'tool_use') {
          const toolCall = msg.toolCalls?.find(tc => tc.id === block.toolId);
          if (toolCall) {
            this.#renderToolCall(contentEl, toolCall, msg, live);
            renderedToolIds.add(toolCall.id);
          }
        } else if (block.type === 'task_notification') {
          this.#finalizer.renderTaskNotification(contentEl, block.content);
        } else if (block.type === 'notice' || block.type === 'error') {
          void this.renderReport(contentEl, block);
        } else if (block.type === 'stop_hook') {
          renderStopHook(contentEl, block.content, block.elapsedSeconds);
        } else if (block.type === 'context_compacted') {
          const boundaryEl = contentEl.createDiv({ cls: 'claudian-compact-boundary' });
          boundaryEl.createSpan({ cls: 'claudian-compact-boundary-label', text: t('chat.compaction.done') });
        } else if (block.type === 'subagent') {
          const taskToolCall = msg.toolCalls?.find((toolCall) => {
            if (toolCall.id !== block.subagentId) return false;
            const adapter = this.#resolveSubagentAdapter(toolCall.name);
            return adapter?.protocol === 'managed-agent'
              && adapter.isSpawnTool(toolCall.name);
          });
          if (!taskToolCall) continue;

          this.#renderTaskSubagent(contentEl, taskToolCall, block.mode, live);
          renderedToolIds.add(taskToolCall.id);
        }
      }

      // Defensive fallback: preserve tool visibility when contentBlocks/toolCalls drift on reload.
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const toolCall of msg.toolCalls) {
          if (renderedToolIds.has(toolCall.id)) continue;
          this.#renderToolCall(contentEl, toolCall, msg, live);
          renderedToolIds.add(toolCall.id);
        }
      }
    } else {
      // Fallback for old conversations without contentBlocks
      if (msg.content.trim() && !live?.options.isResponseOpen(msg.id)) {
        this.#renderStoredText(contentEl, {
          markdown: ProviderRegistry.prepareAssistantMarkdown(this.getCapabilities().providerId, msg.content),
          copy: msg.content,
        });
      }
      if (msg.toolCalls) {
        for (const toolCall of msg.toolCalls) {
          this.#renderToolCall(contentEl, toolCall, msg, live);
        }
      }
    }
  }

  /**
   * Renders a tool call with special handling for Write/Edit, Agent (subagent),
   * and Codex collab agent lifecycle tools.
   */
  #renderToolCall(contentEl: HTMLElement, toolCall: ToolCallInfo, msg?: ChatMessage, live?: MessageLiveScope): void {
    if (!this.#shouldRenderToolCall(toolCall, msg)) return;
    const subagentAdapter = this.#resolveSubagentAdapter(toolCall.name);

    if (!subagentAdapter && toolCall.subagent) {
      // A provider can reconstruct a finished agent from history without a live lifecycle protocol.
      renderAgentToolCard(contentEl, toolCall.subagent, 'stored', toolCall);
    } else if (
      subagentAdapter?.protocol === 'managed-agent'
      && subagentAdapter.isSpawnTool(toolCall.name)
    ) {
      this.#renderTaskSubagent(contentEl, toolCall, undefined, live);
    } else if (
      subagentAdapter?.protocol === 'lifecycle'
      && (subagentAdapter.isSpawnTool(toolCall.name) || toolCall.subagent?.lifecycleSource === 'session')
      && msg
    ) {
      this.#renderProviderLifecycleSubagent(contentEl, toolCall, msg, live);
    } else {
      const view = renderToolCard(contentEl, toolCall, { mode: live?.open ? 'live' : 'stored' });
      if (live?.open) live.options.onToolRendered(toolCall, view);
    }
  }

  #shouldRenderToolCall(toolCall: ToolCallInfo, msg?: ChatMessage): boolean {
    if (isSilentWriteStdinTool(toolCall)) return false;
    if (toolCall.name === 'custom_tool_call_output') return false;

    const subagentAdapter = this.#resolveSubagentAdapter(toolCall.name);
    if (
      subagentAdapter?.protocol === 'managed-agent'
      && subagentAdapter.isOutputTool(toolCall.name)
    ) return false;
    if (
      subagentAdapter?.protocol === 'lifecycle'
      && subagentAdapter.isHiddenTool(toolCall.name)
      && msg
      && this.#isFullyOwnedProviderSubagentTool(toolCall, msg, subagentAdapter)
    ) return false;

    return true;
  }

  #isFullyOwnedProviderSubagentTool(
    toolCall: ToolCallInfo,
    msg: ChatMessage,
    adapter: ProviderSubagentLifecycleAdapter,
  ): boolean {
    // Every tool call of a message asks; within a stored range, index its spawns once.
    let byAdapter = this.#pass?.spawnIds.get(msg);
    let agentIdToSpawnId = byAdapter?.get(adapter);
    if (!agentIdToSpawnId) {
      agentIdToSpawnId = this.#indexSpawns(msg, adapter);
      if (this.#pass) {
        if (!byAdapter) this.#pass.spawnIds.set(msg, byAdapter = new Map<ProviderSubagentLifecycleAdapter, Map<string, string>>());
        byAdapter.set(adapter, agentIdToSpawnId);
      }
    }
    return adapter.isToolCallFullyOwned(toolCall, agentIdToSpawnId);
  }

  #indexSpawns(msg: ChatMessage, adapter: ProviderSubagentLifecycleAdapter): Map<string, string> {
    const agentIdToSpawnId = new Map<string, string>();
    for (const sibling of msg.toolCalls ?? []) {
      if (!adapter.isSpawnTool(sibling.name) && sibling.subagent?.lifecycleSource !== 'session') continue;
      const spawnResult = adapter.extractSpawnResult(sibling.result, sibling);
      const agentId = spawnResult.agentId
        ?? adapter.buildSubagentInfo(sibling, msg.toolCalls ?? []).agentId;
      if (agentId) agentIdToSpawnId.set(agentId, sibling.id);
      for (const alias of spawnResult.aliases ?? []) agentIdToSpawnId.set(alias, sibling.id);
    }
    return agentIdToSpawnId;
  }

  #renderTaskSubagent(
    contentEl: HTMLElement,
    toolCall: ToolCallInfo,
    modeHint?: 'sync' | 'async',
    live?: MessageLiveScope,
  ): void {
    if (live && (live.open || live.options.isSubagentTracked(toolCall.id))) {
      if (toolCall.subagent) {
        live.options.renderSubagent(contentEl, toolCall.subagent);
        return;
      }
      if (live.options.reservePendingSubagent(contentEl, toolCall.id)) return;
    }
    renderAgentToolCard(contentEl, resolveStoredTaskSubagent(toolCall, modeHint), 'stored', toolCall);
  }

  /**
   * Consolidates provider lifecycle tools (spawn + wait/close)
   * into a single subagent block with prompt and result.
   */
  #renderProviderLifecycleSubagent(
    contentEl: HTMLElement,
    spawnToolCall: ToolCallInfo,
    msg: ChatMessage,
    live?: MessageLiveScope,
  ): void {
    if (live && spawnToolCall.subagent && (live.open || live.options.isSubagentTracked(spawnToolCall.id))) {
      live.options.renderSubagent(contentEl, spawnToolCall.subagent);
      return;
    }
    const subagentAdapter = this.#resolveSubagentAdapter(spawnToolCall.name);
    if (!subagentAdapter || subagentAdapter.protocol !== 'lifecycle') {
      renderToolCard(contentEl, spawnToolCall, { mode: 'stored' });
      return;
    }

    renderAgentToolCard(contentEl, subagentAdapter.buildSubagentInfo(spawnToolCall, msg.toolCalls ?? []), 'stored', spawnToolCall);
  }

  // ============================================
  // Image Rendering
  // ============================================

  /** Renders image attachments above a message; each opens a full-size preview. */
  #renderMessageImages(images: ImageAttachment[]): HTMLElement {
    const imagesEl = this.messagesEl.createDiv({ cls: 'claudian-message-images' });

    for (const image of images) {
      const imageWrapper = imagesEl.createEl('button', {
        cls: 'claudian-message-image',
        attr: {
          'aria-label': t('chat.images.previewImage', { name: image.name }),
          type: 'button',
        },
      });
      imageWrapper.createEl('img', {
        attr: {
          alt: image.name,
          src: `data:${image.mediaType};base64,${image.data}`,
        },
      });

      imageWrapper.addEventListener('click', () => this.#openImagePreview(imageAttachmentPreview(image)));
    }
    return imagesEl;
  }

  // ============================================
  // Content Rendering
  // ============================================

  #openImagePreview(image: ImagePreviewSource): void {
    if (this.#markdown.isDisposed) return;
    this.imagePreviewModal.open(this.messagesEl.ownerDocument ?? window.document, image, this.app.keymap);
  }

  /** Opens images embedded in rendered replies; one delegated handler covers every render path. */
  readonly #onEmbeddedImageClick = (event: MouseEvent): void => {
    const preview = getImagePreview(event.target as HTMLElement);
    if (preview) this.#openImagePreview(preview);
  };

  /**
   * Lends transcript rendering to a surface outside the transcript, such as the task panel's agent
   * view: Markdown renders owned by `rootEl`, and the image, file and session links in it open as the
   * transcript's do, and its formulas copy as TeX. The surface's owner disposes it when the surface leaves.
   */
  createContentSurface(rootEl: HTMLElement): ContentSurface {
    const markdown = new MarkdownContentRenderer(this.app, this.#component, rootEl, () => this.plugin.settings);
    rootEl.addEventListener('click', this.#onEmbeddedImageClick);
    const removeFileLinks = registerFileLinkHandler(this.app, rootEl);
    const removeSessionLinks = registerSessionLinkHandler(rootEl, id => { void this.#openSession(id); }, id => {
      const summary = this.plugin.getConversationSummary(id);
      return summary ? { title: summary.title || undefined, providerId: summary.providerId } : null;
    });
    const removeMathCopy = registerMathCopyHandler(rootEl);
    return {
      renderMarkdown: (el, text) => { void markdown.render(el, text); },
      release: el => markdown.release(el),
      dispose: () => {
        markdown.dispose();
        rootEl.removeEventListener('click', this.#onEmbeddedImageClick);
        removeFileLinks();
        removeSessionLinks();
        removeMathCopy();
      },
    };
  }

  /** Renders markdown content with code block enhancements. */
  renderContent(
    el: HTMLElement,
    markdown: string,
    options?: RenderContentOptions
  ): Promise<void> {
    return this.#markdown.render(el, markdown, options);
  }

  /** Renders a streaming snapshot, re-rendering only the blocks that changed since the last one. */
  renderStreamingContent(el: HTMLElement, markdown: string, options?: RenderContentOptions): Promise<void> {
    return this.#markdown.renderStreaming(el, markdown, options);
  }

  /** Brings a streamed element to its final render, keeping blocks that already match it. */
  finishStreamingContent(el: HTMLElement, markdown: string, options?: RenderContentOptions): Promise<void> {
    return this.#markdown.finishStreaming(el, markdown, options);
  }

  private findMessageEl(id: string): HTMLElement | null {
    const cached = this.messageEls.get(id);
    if (cached && this.messagesEl.contains(cached)) return cached;
    this.messageEls.delete(id);
    return this.messagesEl.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  }

  // ============================================
  // Message Actions
  // ============================================

  addTextCopyButton(textEl: HTMLElement, markdown: string): void {
    this.#actions.addTextCopyButton(textEl, markdown);
  }

  refreshActionButtons(msg: ChatMessage, allMessages?: ChatMessage[], index?: number): void {
    this.#actions.refreshActionButtons(msg, allMessages, index);
  }

  refreshBranchButtons(messages: readonly ChatMessage[]): void {
    this.#actions.refreshBranchButtons(messages);
  }

  refreshBranchButtonState(): void {
    this.#actions.refreshBranchButtonState();
  }
}
