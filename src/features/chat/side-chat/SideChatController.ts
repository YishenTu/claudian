import type { Component } from 'obsidian';
import { Notice } from 'obsidian';

import { detectSideChatCommand } from '@/core/commands/builtInCommands';
import type { ProviderExecutionContext } from '@/core/execution';
import { createProviderHistoryPathContext } from '@/core/providers/historyPathContext';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ImageAttachment } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ForkSourceUnavailableReason } from '@/features/chat/conversation/forkSourceTypes';
import { resolveSessionInstructions } from '@/features/chat/execution/projectInstructions';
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
import { getVaultPath } from '@/utils/path';

export interface SideChatControllerDeps {
  readonly plugin: ChatFeatureHost;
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

/**
 * Per-main-conversation owner of at most one temporary side chat.
 *
 * Panel expansion alone derives the composer destination; there is no separate
 * selector. Side state lives in memory and is disposed with the parent runtime.
 */
export class SideChatController {
  #presentation: SideChatControllerPresentation | null = null;
  #panel: SideChatPanel | null = null;
  #runtime: SideChatRuntime | null = null;
  #collapsedHost: HTMLElement | null = null;
  #mainPlaceholder: string | null = null;
  #startSequence = 0;
  /** The start that owns the side chat until it settles; discard or shutdown supersede it at once. */
  #startingSequence: number | null = null;
  #startingCommand: SideChatCommandSubmission | null = null;
  #pendingStart: Promise<boolean> | null = null;
  #previewActive = false;
  #disposed = false;
  #disposal: Promise<void> | null = null;

  constructor(private readonly deps: SideChatControllerDeps) {}

  attachPresentation(presentation: SideChatControllerPresentation): void {
    if (this.#presentation) throw new Error('Side chat controller already attached');
    this.#presentation = presentation;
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
    this.#mainPlaceholder = null;
    this.#presentation = null;
  }

  get isExpanded(): boolean {
    return this.#panel?.isExpanded ?? false;
  }

  /** Expanded means Side; collapsed or absent means Main. */
  get destination(): SideChatDestination {
    return this.#runtime !== null && this.isExpanded ? 'side' : 'main';
  }

  get isWorking(): boolean { return this.#isStarting || (this.#runtime?.isWorking ?? false); }

  get #isStarting(): boolean {
    return this.#startingSequence !== null && this.#startingSequence === this.#startSequence;
  }

  get runtime(): SideChatRuntime | null {
    return this.#runtime;
  }

  setCollapsedHost(host: HTMLElement | null): void {
    this.#collapsedHost = host;
    this.#panel?.setCollapsedHost(host);
  }

  /** Draft-only colour preview; it never captures a source or starts work. */
  handleComposerInput(): void {
    const isPreview = this.destination === 'main'
      && detectSideChatCommand(this.#presentation?.getInputEl().value ?? '') !== null;
    if (isPreview === this.#previewActive) return;
    this.#previewActive = isPreview;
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
    if (this.#disposed) return false;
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

    this.#startingCommand = command;
    const pending = this.#startSideChat(command);
    this.#pendingStart = pending;
    try {
      return await pending;
    } finally {
      if (this.#pendingStart === pending) this.#pendingStart = null;
      if (this.#startingCommand === command) this.#startingCommand = null;
    }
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
    this.#startingCommand?.cancel();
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
    if (!this.#runtime && !this.#panel && !this.#isStarting) return;
    this.#startSequence += 1;
    this.#startingCommand?.cancel();
    const pendingStart = this.#pendingStart;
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
    if (this.#disposed) return;
    this.#disposed = true;
    this.#startSequence += 1;
    this.#startingCommand?.cancel();
    this.#runtime?.beginShutdown();
  }

  dispose(): Promise<void> {
    this.beginShutdown();
    return this.#disposal ??= this.#disposeOnce();
  }

  async #disposeOnce(): Promise<void> {
    const runtime = this.#runtime;
    this.#runtime = null;
    this.#teardownPanel();
    await Promise.all([runtime?.dispose(), this.#pendingStart]);
  }

  async #startSideChat(
    command: SideChatCommandSubmission,
  ): Promise<boolean> {
    const parent = this.deps.parent;
    const sequence = ++this.#startSequence;
    this.#startingSequence = sequence;
    this.deps.onStatusChanged?.();
    let transferred = false;
    try {
      const capture = await parent.captureForkSource();
      if (sequence !== this.#startSequence || this.#disposed) return false;
      if (!capture.ok) {
        new Notice(describeUnavailable(capture.reason));
        return false;
      }

      const providerId = capture.context.providerId ?? parent.providerId;
      if (!providerId) return false;
      const source: SideChatSource = {
        conversationId: capture.context.sourceConversationId,
        linkedContentPath: capture.context.linkedContentPath,
        messages: capture.context.messages,
        providerId,
        providerState: capture.context.sourceProviderState,
        resumeAt: capture.context.resumeAt,
        selectedModel: capture.context.sourceSelectedModel,
        sessionId: capture.context.sourceSessionId,
        sessionInstructions: resolveSessionInstructions(this.deps.plugin.projects, capture.context),
      };

      this.deps.drafts.changeDestination(() => this.#createRuntime(source));
      this.deps.onDestinationChanged();
      transferred = true;
      await this.#runtime!.submit(command);
      return true;
    } catch (error) {
      new Notice(t('chat.sideChat.startFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
      return false;
    } finally {
      if (!transferred) {
        command.cancel();
        await command.settled;
      }
      if (this.#startingSequence === sequence) this.#startingSequence = null;
      this.deps.onStatusChanged?.();
    }
  }

  #assertForkSourceCurrent(source: SideChatSource): void {
    const parent = this.deps.parent;
    // A full-session fork copies the parent as it is when created, so it must still end at the captured reply.
    const fullSession = ProviderRegistry.getCapabilities(source.providerId).forkMode === 'full-session';
    if (parent.isLive && parent.conversationId === source.conversationId
      && (!fullSession || parent.isSettledAt(source.messages.at(-1)?.id))) return;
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
    this.#panel = panel;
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
            { lifecycle: 'ephemeral' },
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
    this.#presentation?.composerEl.removeClass('claudian-side-chat-prompt');
    this.#panel?.destroy();
    this.#panel = null;
    this.#previewActive = false;
    this.#presentation?.inputWrapperEl.removeClass('claudian-input-side-chat-preview');
  }

  #setExpanded(expanded: boolean): void {
    const panel = this.#panel;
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
    this.#previewActive = false;
    this.#presentation?.inputWrapperEl.removeClass('claudian-input-side-chat-preview');

    const inputEl = this.#presentation?.getInputEl();
    if (!inputEl) return;
    if (isSide) {
      this.#mainPlaceholder ??= inputEl.placeholder;
      inputEl.placeholder = t('chat.sideChat.placeholder');
      inputEl.setAttribute('aria-label', t('chat.sideChat.composerLabel'));
    } else {
      if (this.#mainPlaceholder !== null) inputEl.placeholder = this.#mainPlaceholder;
      inputEl.removeAttribute('aria-label');
    }
  }

  #syncPromptPresentation(): void {
    this.#presentation?.composerEl.toggleClass('claudian-side-chat-prompt',
      this.isExpanded && this.#runtime?.state.attention?.kind === 'action-required');
  }

  #refreshPanel(): void {
    this.#syncPromptPresentation();
    const runtime = this.#runtime;
    const panel = this.#panel;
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
