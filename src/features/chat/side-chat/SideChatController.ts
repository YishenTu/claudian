import type { Component } from 'obsidian';
import { Notice } from 'obsidian';

import { detectSideChatCommand } from '@/core/commands/builtInCommands';
import type { ProviderExecutionContext } from '@/core/execution';
import { createProviderHistoryPathContext } from '@/core/providers/historyPathContext';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ImageAttachment } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ForkSourceUnavailableReason } from '@/features/chat/conversation/forkSourceTypes';
import { resolveSessionInstructions } from '@/features/chat/execution/SessionInstructions';
import { SideChatCommandSubmission } from '@/features/chat/side-chat/SideChatCommandSubmission';
import { SideChatPanel } from '@/features/chat/side-chat/SideChatPanel';
import { SideChatRuntime } from '@/features/chat/side-chat/SideChatRuntime';
import {
  type SideChatDestination,
  type SideChatParent,
  type SideChatSettingsProjection,
  type SideChatSource,
} from '@/features/chat/side-chat/SideChatTypes';
import type { FullHeightLease } from '@/features/chat/state/FullHeightLease';
import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { getVaultPath } from '@/utils/path';

export interface SideChatControllerDeps {
  readonly plugin: ChatSessionHost;
  readonly drafts: Pick<ComposerDraftController, 'capture' | 'consume' | 'restore' | 'changeDestination'>;
  readonly parent: SideChatParent;
  readonly onDestinationChanged: () => void;
  readonly onStatusChanged?: () => void;
  readonly onSettingsChanged?: () => void;
}

export interface SideChatControllerPresentation {
  readonly component: Component;
  readonly composerEl: HTMLElement;
  readonly inputWrapperEl: HTMLElement;
  readonly getInputEl: () => ComposerInputElement;
  /** The tab's lower surfaces: one open at a time, one at full height. */
  readonly fullHeight: FullHeightLease;
}

interface SideChatStart {
  phase: 'starting' | 'discarded';
  /** Null when the child opens for the user to write in. */
  readonly command: SideChatCommandSubmission | null;
  pending: Promise<boolean>;
}

/**
 * Per-main-conversation owner of at most one temporary side chat.
 *
 * Panel expansion alone derives the composer destination; there is no separate
 * selector. Side state lives in memory and is disposed with the parent runtime.
 */
export class SideChatController {
  // A child survives detaching its panel, and a chip host can be supplied before the panel mounts.
  #runtime: SideChatRuntime | null = null;
  #presentation: (SideChatControllerPresentation & { panel?: SideChatPanel; mainPlaceholder?: string }) | null = null;
  #collapsedHost: HTMLElement | null = null;
  #start: SideChatStart | null = null;
  readonly #disposal = new AsyncDisposal();

  constructor(private readonly deps: SideChatControllerDeps) {}

  attachPresentation(presentation: SideChatControllerPresentation): void {
    if (this.#presentation) throw new Error('Side chat controller already attached');
    this.#presentation = { ...presentation };
    if (this.#runtime) {
      this.#mountPanel();
      this.#setExpanded(false);
    }
  }

  detachPresentation(): void {
    this.deps.drafts.changeDestination(() => {
      this.#runtime?.detachPresentation();
      this.#teardownPanel();
      this.#applyDestinationPresentation('main');
    });
    this.#collapsedHost = null;
    this.#presentation = null;
  }

  get isExpanded(): boolean {
    return this.#presentation?.panel?.isExpanded ?? false;
  }

  /** Expanded means Side; collapsed or absent means Main. */
  get destination(): SideChatDestination {
    return this.#runtime !== null && this.isExpanded ? 'side' : 'main';
  }

  get isWorking(): boolean { return this.#isStarting || (this.#runtime?.isWorking ?? false); }

  get #isStarting(): boolean {
    return this.#start?.phase === 'starting';
  }

  get runtime(): SideChatRuntime | null {
    return this.#runtime;
  }

  setCollapsedHost(host: HTMLElement | null): void {
    this.#collapsedHost = host;
    this.#presentation?.panel?.setCollapsedHost(host);
  }

  /** Draft-only colour preview; it never captures a source or starts work. */
  handleComposerInput(): void {
    const isPreview = this.destination === 'main'
      && detectSideChatCommand(this.#presentation?.getInputEl().value ?? '') !== null;
    this.#presentation?.inputWrapperEl.toggleClass('claudian-input-side-chat-preview', isPreview);
  }

  /**
   * Handles a submitted side command. Returns true when the submitted draft was
   * consumed; a rejected command leaves the composer untouched.
   */
  async handleCommandSubmission(
    argument: string,
    images: readonly ImageAttachment[],
    context?: ProviderExecutionContext,
  ): Promise<boolean> {
    if (this.destination === 'side') {
      new Notice(t('chat.sideChat.nestedUnavailable'));
      return false;
    }
    if (!argument) {
      new Notice(t('chat.sideChat.needsPrompt'));
      return false;
    }
    if (this.#disposal.started) return false;
    if (this.#isStarting && !this.#runtime) {
      new Notice(t('chat.sideChat.alreadyExists'));
      return false;
    }

    // Capture and consume before any await; recovery belongs to the original main draft.
    const original = this.deps.drafts.capture('main');
    const consumed = detectSideChatCommand(original.content) !== null;
    if (consumed) this.#clearComposer();
    const command = new SideChatCommandSubmission(this.deps.plugin, { content: argument, images, context }, error => {
      if (consumed) this.deps.drafts.restore('main', original, { merge: true });
      if (error) new Notice(error instanceof Error ? error.message : 'Could not prepare the side command.');
    });
    if (this.#runtime) {
      // A collapsed existing child is resumed, never replaced.
      const runtime = this.#runtime;
      if (runtime.isWorking) {
        if (!runtime.enqueue(command)) { command.cancel(); return false; }
        this.handleComposerInput();
        new Notice(t('chat.sideChat.queued'));
        return true;
      }
      this.#setExpanded(true);
      await runtime.submit(command);
      return true;
    }

    return this.#admitStart(command);
  }

  /**
   * Shows the side composer, first creating a child that waits for its first question if there is none.
   * Returns whether the attached composer now writes to it.
   */
  async open(): Promise<boolean> {
    if (this.#runtime) {
      this.#setExpanded(true);
    } else {
      if (this.#disposal.started) return false;
      if (this.#isStarting) {
        new Notice(t('chat.sideChat.alreadyExists'));
        return false;
      }
      await this.#admitStart(null);
    }
    return this.destination === 'side';
  }

  /** Returns false when the child could not accept the turn, so the draft survives. */
  async submitToSide(
    content: string,
    images: readonly ImageAttachment[],
    context?: ProviderExecutionContext,
    displayContent?: string,
  ): Promise<boolean> {
    const runtime = this.#runtime;
    if (!runtime) return false;
    if (runtime.isWorking) {
      new Notice(t('chat.sideChat.busySide'));
      return false;
    }
    await runtime.submit({ content, ...(displayContent !== undefined ? { displayContent } : {}), ...(context ? { context } : {}), images });
    return true;
  }

  cancelSide(): void {
    this.#start?.command?.cancel();
    this.#runtime?.cancel();
  }

  expand(): void {
    if (!this.#runtime) return;
    this.#setExpanded(true);
  }

  collapse(): void {
    if (!this.#runtime) return;
    this.#setExpanded(false);
  }

  async discard(): Promise<void> {
    if (!this.#runtime && !this.#isStarting) return;
    const pendingStart = this.#discardStart();
    const wasSideSelected = this.destination === 'side';
    const runtime = this.#runtime;
    const removePanel = () => {
      this.#runtime = null;
      this.#teardownPanel();
      this.#applyDestinationPresentation('main');
    };
    if (wasSideSelected) this.deps.drafts.changeDestination(removePanel);
    else removePanel();
    this.deps.drafts.restore('side', { content: '', images: [] });
    try {
      this.deps.onDestinationChanged();
    } finally {
      await Promise.all([runtime?.dispose(), pendingStart]);
    }
  }

  setTabActive(active: boolean): void {
    this.#runtime?.setTabActive(active);
  }

  updateSideSettings(patch: SideChatSettingsProjection): void {
    this.#runtime?.updateSettings(patch);
  }

  beginShutdown(): void {
    if (!this.#disposal.begin()) return;
    void this.#discardStart();
    this.#runtime?.beginShutdown();
  }

  dispose(): Promise<void> {
    this.beginShutdown();
    return this.#disposal.run(() => this.#disposeOnce());
  }

  async #disposeOnce(): Promise<void> {
    const runtime = this.#runtime;
    this.#runtime = null;
    this.#teardownPanel();
    await Promise.all([runtime?.dispose(), this.#start?.pending]);
  }

  #discardStart(): Promise<boolean> | undefined {
    const start = this.#start;
    if (!start) return;
    start.phase = 'discarded';
    start.command?.cancel();
    return start.pending;
  }

  async #admitStart(command: SideChatCommandSubmission | null): Promise<boolean> {
    const start: SideChatStart = { phase: 'starting', command, pending: Promise.resolve(false) };
    this.#start = start;
    start.pending = this.#startSideChat(start);
    this.deps.onStatusChanged?.();
    try {
      return await start.pending;
    } finally {
      if (this.#start === start) this.#start = null;
      this.deps.onStatusChanged?.();
    }
  }

  async #startSideChat(start: SideChatStart): Promise<boolean> {
    const { command } = start;
    const parent = this.deps.parent;
    const presentation = this.#presentation;
    let transferred = false;
    try {
      const capture = await parent.captureForkSource();
      if (this.#start !== start || start.phase === 'discarded') return false;
      // Without a command, only the composer that asked has a use for the child.
      if (!command && this.#presentation !== presentation) return false;
      if (!capture.ok) {
        new Notice(describeUnavailable(capture.reason));
        return false;
      }

      const providerId = capture.context.providerId ?? parent.providerId;
      if (!providerId) return false;
      const source: SideChatSource = {
        conversationId: capture.context.sourceConversationId,
        providerId,
        providerState: capture.context.sourceProviderState,
        resumeAt: capture.context.resumeAt,
        sessionId: capture.context.sourceSessionId,
        sessionInstructions: resolveSessionInstructions(this.deps.plugin, capture.context),
      };

      this.deps.drafts.changeDestination(() => this.#createRuntime(source));
      this.deps.onDestinationChanged();
      transferred = true;
      if (command) await this.#runtime!.submit(command);
      return true;
    } catch (error) {
      new Notice(t('chat.sideChat.startFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
      return false;
    } finally {
      if (command && !transferred) {
        command.cancel();
        await command.settled;
      }
    }
  }

  #assertForkSourceCurrent(source: SideChatSource): void {
    const parent = this.deps.parent;
    if (parent.isLive && parent.conversationId === source.conversationId) return;
    throw new Error(t('chat.sideChat.sourceChanged'));
  }

  #mountPanel(): void {
    const presentation = this.#presentation;
    const runtime = this.#runtime;
    if (!presentation || !runtime) return;
    const panel = new SideChatPanel(presentation.composerEl, {
      onCollapse: () => this.collapse(),
      onDiscard: () => { void this.discard(); },
      onExpand: () => this.expand(),
    }, presentation.fullHeight);
    presentation.composerEl.insertBefore(panel.rootEl, presentation.composerEl.firstChild);
    presentation.panel = panel;
    panel.setCollapsedHost(this.#collapsedHost);
    runtime.attachPresentation({ component: presentation.component, messagesEl: panel.messagesEl, getPromptParentEl: () => panel.promptsEl });
    this.#applyDestinationPresentation('side');
    this.#refreshPanel();
  }

  #createRuntime(source: SideChatSource): void {
    const vaultPath = getVaultPath(this.deps.plugin.app);
    const settingsSnapshot = this.deps.parent.getSettings();
    const runtime = new SideChatRuntime({
      buildChildResumeState: async () => {
        this.#assertForkSourceCurrent(source);
        const state = await ProviderRegistry
          .getConversationHistoryService(source.providerId)
          .buildForkProviderState(
            source.sessionId,
            source.resumeAt,
            source.providerState,
            vaultPath,
            createProviderHistoryPathContext(this.deps.plugin.settings, source.providerId, vaultPath),
          );
        this.#assertForkSourceCurrent(source);
        return state;
      },
      lifecycleRegistry: this.deps.plugin.providerHost.executionLifecycleRegistry,
      onError: error => {
        new Notice(error instanceof Error ? error.message : 'Side chat execution failed.');
      },
      onStatusChanged: () => this.#refreshPanel(),
      onSettingsChanged: () => this.deps.onSettingsChanged?.(),
      plugin: this.deps.plugin,
      resolveBackend: providerId => ProviderRegistry.createExecutionBackend(
        this.deps.plugin.providerHost,
        providerId,
      ),
      settings: {
        model: settingsSnapshot.model,
        permissionMode: settingsSnapshot.permissionMode,
        reasoning: settingsSnapshot.reasoning,
        serviceTier: settingsSnapshot.serviceTier,
      },
      source,
      workingDirectory: vaultPath ?? '.',
    });
    this.#runtime = runtime;
    this.#mountPanel();
    this.#refreshPanel();
  }

  #teardownPanel(): void {
    const presentation = this.#presentation;
    if (!presentation) return;
    presentation.composerEl.removeClass('claudian-side-chat-prompt');
    presentation.panel?.destroy();
    delete presentation.panel;
    presentation.inputWrapperEl.removeClass('claudian-input-side-chat-preview');
  }

  #setExpanded(expanded: boolean): void {
    const panel = this.#presentation?.panel;
    if (!panel || panel.isExpanded === expanded) return;

    this.deps.drafts.changeDestination(() => {
      panel.setExpanded(expanded);
      this.#applyDestinationPresentation(expanded ? 'side' : 'main');
    });
    this.deps.onDestinationChanged();
  }

  #applyDestinationPresentation(destination: SideChatDestination): void {
    const isSide = destination === 'side';
    this.#runtime?.setPromptActive(isSide);
    this.#presentation?.composerEl.toggleClass('claudian-side-chat-expanded', isSide);
    this.#syncPromptPresentation();
    this.#presentation?.inputWrapperEl.removeClass('claudian-input-side-chat-preview');

    const presentation = this.#presentation;
    if (!presentation) return;
    const inputEl = presentation.getInputEl();
    if (isSide) {
      presentation.mainPlaceholder ??= inputEl.placeholder;
      inputEl.placeholder = t('chat.sideChat.placeholder');
      inputEl.setAccessibleName?.(t('chat.sideChat.composerLabel'));
    } else {
      if (presentation.mainPlaceholder !== undefined) inputEl.placeholder = presentation.mainPlaceholder;
      inputEl.setAccessibleName?.(null);
    }
  }

  get isShowingPrompt(): boolean {
    return this.isExpanded && this.#runtime?.state.attention?.kind === 'action-required';
  }

  #syncPromptPresentation(): void {
    this.#presentation?.composerEl.toggleClass('claudian-side-chat-prompt', this.isShowingPrompt);
  }

  #refreshPanel(): void {
    this.#syncPromptPresentation();
    const runtime = this.#runtime;
    const panel = this.#presentation?.panel;
    if (runtime && panel) panel.update(runtime.status, {
      queuedCount: runtime.queuedCount,
      title: runtime.title,
      error: runtime.lastError,
    });
    this.deps.onStatusChanged?.();
  }

  #clearComposer(): void {
    this.deps.drafts.consume();
  }
}

function describeUnavailable(reason: ForkSourceUnavailableReason): string {
  switch (reason) {
    case 'unsupported-provider':
      return t('chat.sideChat.unsupportedProvider');
    case 'streaming':
    case 'rewinding':
    case 'stale-binding':
      return t('chat.sideChat.unavailableBusy');
    case 'no-messages':
    case 'no-checkpoint':
      return t('chat.sideChat.unavailableNoCheckpoint');
    case 'no-session':
      return t('chat.sideChat.unavailableNoSession');
  }
}
