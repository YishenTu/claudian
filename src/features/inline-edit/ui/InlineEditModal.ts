import { type Range, StateEffect, StateField, type Text } from '@codemirror/state';
import type { DecorationSet } from '@codemirror/view';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { App, Component, Editor, MarkdownView } from 'obsidian';
import { Notice } from 'obsidian';

import type { InlineEditService } from '@/core/auxiliary/InlineEditService';
import type { CursorContext } from '@/core/prompt/editorContext';
import type { InlineEditRequest } from '@/core/prompt/inlineEdit';
import { createCatalogCommandDiscoveryStore, discoverSessionlessCommands } from '@/core/providers/commands/catalogCommandDiscovery';
import { getHiddenCommandSet } from '@/core/providers/commands/hiddenCommands';
import { getProviderSettingsSnapshotWithModel } from '@/core/providers/conversationModel';
import { getEnabledProviderForModel } from '@/core/providers/modelRouting';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderChatUIConfig, ProviderId, ProviderUIOption } from '@/core/providers/types';
import type { FeatureHost } from '@/features/FeatureHost';
import type { InlineEditSessionOwner } from '@/features/inline-edit/InlineEditSessionOwner';
import { resolveContextFiles } from '@/features/inline-edit/ui/contextMentionResolver';
import { onInlineEditEditorDestroyed } from '@/features/inline-edit/ui/InlineEditEditorLifetime';
import { renderInlineEditMarkdownPreview } from '@/features/inline-edit/ui/inlineEditMarkdownPreview';
import {
  buildMarkdownDiffDocuments,
  computeMarkdownDiff,
  countDiffLines,
  type DiffOp,
  diffOpsEqual,
} from '@/features/inline-edit/ui/markdownLineDiff';
import { normalizeInsertionText } from '@/features/inline-edit/ui/normalizeInsertionText';
import { highlightRenderedTextChanges } from '@/features/inline-edit/ui/renderedTextDiff';
import { t } from '@/i18n/i18n';
import { MarkdownRenderScope } from '@/shared/components/MarkdownRenderScope';
import { showSelectionHighlight } from '@/shared/components/SelectionHighlight';
import {
  ComposerDropdownController,
  MentionSource,
  SlashCommandSource,
} from '@/shared/composer-dropdown';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';
import { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';
import type { ModelPickerCallbacks, ModelPickerSettings } from '@/shared/toolbar/types';
import { registerFileLinkHandler } from '@/utils/fileLink';
import { getEditorView } from '@/utils/obsidianCompat';

export type InlineEditContext =
  | { mode: 'selection'; selectedText: string }
  | { mode: 'cursor'; cursorContext: CursorContext };

const showInlineEdit = StateEffect.define<{
  inputPos: number;
  selFrom: number;
  selTo: number;
  widget: InlineEditSession;
  isInbetween?: boolean;
}>();
const showReview = StateEffect.define<{
  /** The source the preview stands in for, or null when the source stays visible. */
  hidden: { from: number; to: number } | null;
  diffOps: DiffOp[];
  previewPos: number;
  widget: InlineEditSession;
}>();
const hideInlineEdit = StateEffect.define<null>();
/** Moves the edit's widgets above the line holding this position. */
const moveInlineEditAbove = StateEffect.define<number>();

class InputWidget extends WidgetType {
  constructor(private controller: InlineEditSession) {
    super();
  }
  toDOM(): HTMLElement {
    return this.controller.createInputDOM();
  }
  destroy(dom: HTMLElement): void {
    this.controller.destroyInputDOM(dom);
  }
  eq(): boolean {
    return false;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class MarkdownDiffWidget extends WidgetType {
  constructor(private diffOps: DiffOp[], private controller: InlineEditSession) {
    super();
  }
  toDOM(): HTMLElement {
    return this.controller.createDiffPreviewDOM(this.diffOps);
  }
  destroy(dom: HTMLElement): void {
    this.controller.destroyDiffPreviewDOM(dom);
  }
  eq(other: MarkdownDiffWidget): boolean {
    return diffOpsEqual(this.diffOps, other.diffOps);
  }
  ignoreEvent(): boolean {
    return true;
  }
}

function buildInlineEditInputDecorations(options: {
  doc: Text;
  inputPos: number;
  isInbetween?: boolean;
  widget: WidgetType;
}): DecorationSet {
  // Decoration.set(..., true) sorts line and widget decorations by CodeMirror's
  // internal range ordering, including equal-position block widgets at line start.
  const isInbetween = options.isInbetween ?? false;
  const lineStart = options.doc.lineAt(options.inputPos).from;
  return Decoration.set([
    Decoration.line({
      class: 'claudian-inline-input-line',
    }).range(lineStart),
    Decoration.widget({
      widget: options.widget,
      block: !isInbetween,
      side: isInbetween ? 1 : -1,
    }).range(options.inputPos),
  ], true);
}

function getWidgetSpec(decoration: Decoration) {
  return decoration.spec as { widget?: WidgetType; block?: boolean; side?: number };
}

/** Block widgets, because an inline one still sorts inside a block replacement that starts where it stands. */
function moveWidgetsAboveLine(deco: DecorationSet, lineStart: number): DecorationSet {
  const moved: Range<Decoration>[] = [];
  for (const cursor = deco.iter(); cursor.value; cursor.next()) {
    const { block, side, widget } = getWidgetSpec(cursor.value);
    if (widget) moved.push(Decoration.widget({ widget, block: true, side: block ? side : -1 }).range(lineStart));
  }
  return deco.update({ filter: (_from, _to, value) => !getWidgetSpec(value).widget, add: moved, sort: true });
}

/**
 * Live Preview replaces a formula, callout or diagram with its rendering once focus leaves the note for the
 * instruction. That drops every widget inside the block, so keep the edit above it.
 */
const keepInlineEditVisible = EditorView.updateListener.of(({ state, view }) => {
  const deco = state.field(inlineEditField, false);
  if (!deco) return;
  let widgetPos: number | null = null;
  for (const cursor = deco.iter(); cursor.value && widgetPos === null; cursor.next()) {
    if (getWidgetSpec(cursor.value).widget) widgetPos = cursor.from;
  }
  if (widgetPos === null) return;
  const pos = widgetPos;
  let visiblePos = pos;
  for (const source of state.facet(EditorView.decorations)) {
    // Only directly provided sets can replace line breaks or whole blocks; view plugins supply functions.
    if (typeof source === 'function') continue;
    source.between(pos, pos, (from, to, value) => {
      if (value.point && from < pos && to >= pos) visiblePos = Math.min(visiblePos, from);
    });
  }
  if (visiblePos < pos) view.dispatch({ effects: moveInlineEditAbove.of(visiblePos) });
});

const inlineEditField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (deco, tr) => {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(showInlineEdit)) {
        // Block above line for selection/inline mode, inline widget for inbetween mode
        deco = buildInlineEditInputDecorations({
          doc: tr.state.doc,
          inputPos: e.value.inputPos,
          isInbetween: e.value.isInbetween,
          widget: new InputWidget(e.value.widget),
        });
      } else if (e.is(showReview)) {
        // The composer stays above the preview (the lower side sorts first) for follow-up instructions.
        const { diffOps, hidden, previewPos, widget } = e.value;
        deco = Decoration.set([
          Decoration.widget({ widget: new InputWidget(widget), block: true, side: -2 }).range(previewPos),
          Decoration.widget({
            widget: new MarkdownDiffWidget(diffOps, widget),
            block: true,
            side: -1,
          }).range(previewPos),
          ...(hidden ? [Decoration.replace({}).range(hidden.from, hidden.to)] : []),
        ], true);
      } else if (e.is(moveInlineEditAbove)) {
        deco = moveWidgetsAboveLine(deco, tr.state.doc.lineAt(e.value).from);
      } else if (e.is(hideInlineEdit)) {
        deco = Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => [EditorView.decorations.from(f), keepInlineEditVisible],
});

function getDiffBlockClass(type: DiffOp['type']): string {
  switch (type) {
    case 'delete':
      return 'claudian-diff-del';
    case 'insert':
      return 'claudian-diff-ins';
    default:
      return 'claudian-diff-equal';
  }
}

export type InlineEditDecision =
  | { decision: 'accept'; editedText: string }
  | { decision: 'reject' };

type InlineEditOpening =
  | { phase: 'starting'; releaseEditor: () => void }
  | { phase: 'shown'; session: InlineEditSession }
  | { phase: 'settled' };

type InlineEditSource = { doc: Text; from: number; to: number } & (
  | { mode: 'selection'; selectedText: string; startLine: number }
  | { mode: 'cursor'; cursorContext: CursorContext }
);

/**
 * The edit under review; accepting writes its text over the source range. A selection's proposal
 * previews in place of the selection; a cursor's previews above the cursor.
 */
interface InlineEditProposal {
  text: string;
  diffOps: DiffOp[];
}

/**
 * `generating` while a request runs; `settled` once the edit resolved, which ends every phase. A proposal
 * stays under review while follow-ups are drafted and run, until a newer one replaces it.
 */
type InlineEditPhase =
  | { name: 'editing' | 'generating'; proposal: InlineEditProposal | null }
  | { name: 'settled' };

interface InlineEditProviderContext {
  modelOverride?: string;
  reasoningOverride?: string;
  providerId: ProviderId;
}

/** A provider's settings for listing the models inline edit offers from it. */
function getInlineModelOptionSettings(host: FeatureHost, providerId: ProviderId): Record<string, unknown> {
  return {
    ...getProviderSettingsSnapshotWithModel({ ...host.settings }, providerId),
    environmentVariables: host.getActiveEnvironmentVariables(providerId),
  };
}

/** The saved inline default, while its provider is enabled and still offers its model and effort. */
function resolveSavedInlineEditModel(host: FeatureHost): InlineEditProviderContext | null {
  const saved = host.settings.inlineEditModel;
  if (!saved
    || !ProviderRegistry.getRegisteredProviderIds().includes(saved.providerId)
    || !ProviderRegistry.isEnabled(saved.providerId, host.settings)) {
    return null;
  }
  const settings = getProviderSettingsSnapshotWithModel({ ...host.settings }, saved.providerId);
  const uiConfig = ProviderRegistry.getChatUIConfig(saved.providerId);
  const offered = uiConfig.getModelOptions(getInlineModelOptionSettings(host, saved.providerId))
    .some(option => option.value === saved.model);
  if (!offered) return null;
  const reasoningOffered = uiConfig.getReasoningOptions(saved.model, settings)
    .some(option => option.value === saved.reasoning);
  return {
    modelOverride: saved.model,
    reasoningOverride: reasoningOffered ? saved.reasoning : undefined,
    providerId: saved.providerId,
  };
}

function resolveInlineEditProviderContext(host: FeatureHost): InlineEditProviderContext {
  const saved = resolveSavedInlineEditModel(host);
  if (saved) return saved;
  const selection = host.getActiveModelSelection?.();
  const providerId = selection && ProviderRegistry.isEnabled(selection.providerId, host.settings)
    ? selection.providerId : ProviderRegistry.resolveSettingsProviderId(host.settings);
  const modelOverride = selection?.providerId === providerId ? selection.model : null;

  return {
    modelOverride: modelOverride ?? undefined,
    providerId,
  };
}

export class InlineEditModal {
  constructor(
    private app: App,
    private host: FeatureHost,
    /** Owns the lifetime of rendered previews. */
    private component: Component,
    private editor: Editor,
    private view: MarkdownView,
    private editContext: InlineEditContext,
    private notePath: string,
    private readonly owner: InlineEditSessionOwner,
  ) {}

  async openAndWait(): Promise<InlineEditDecision> {
    // Use the editor/view provided by Obsidian's editorCallback.
    // This avoids timing issues during leaf/view transitions (e.g., navigating via Search in the same tab).
    let editor = this.editor;
    let editorView = getEditorView(editor);

    // Fallback: in rare cases Obsidian may re-initialize the editor between callback and modal open.
    if (!editorView) {
      editor = this.view.editor;
      editorView = getEditorView(editor);
    }

    if (!editorView) {
      new Notice(t('inlineEdit.editorUnavailable'));
      return { decision: 'reject' };
    }

    const sourceDoc = editorView.state.doc;
    const providerContext = resolveInlineEditProviderContext(this.host);
    return new Promise((resolve) => {
      let opening: InlineEditOpening;
      const finish = (result: InlineEditDecision) => {
        if (opening.phase === 'settled') return;
        if (opening.phase === 'starting') opening.releaseEditor();
        opening = { phase: 'settled' };
        releaseOwner?.();
        resolve(result);
      };
      const close = () => {
        try {
          if (opening.phase === 'shown') opening.session.close();
        } finally {
          finish({ decision: 'reject' });
        }
      };
      const releaseOwner = this.owner.claim(close);
      if (!releaseOwner) {
        resolve({ decision: 'reject' });
        return;
      }
      opening = { phase: 'starting', releaseEditor: onInlineEditEditorDestroyed(editorView, close) };
      void ProviderWorkspaceRegistry.ensureInitialized(
        this.host.providerHost,
        providerContext.providerId,
      ).then(() => {
        if (opening.phase !== 'starting') return;
        if (editorView.state.doc !== sourceDoc) {
          new Notice(t('inlineEdit.stale'));
          close();
          return;
        }
        const session = new InlineEditSession(
          this.app,
          this.host,
          this.component,
          editorView,
          editor,
          this.editContext,
          this.notePath,
          finish,
          providerContext,
        );
        opening.releaseEditor();
        opening = { phase: 'shown', session };
        session.show();
      }).catch(() => {
        if (opening.phase === 'settled') return;
        new Notice(t('inlineEdit.initialProviderFailed', { provider: providerContext.providerId }));
        close();
      });
    });
  }
}

export class InlineEditSession {
  // CodeMirror can remount the composer and the preview independently during one edit.
  private preview: { container: HTMLElement; accept: HTMLButtonElement } | null = null;
  /** The agent's latest text reply and the instruction it answers, until a new proposal replaces it. */
  private reply: { instruction: string; markdown: string } | null = null;
  private source: InlineEditSource;
  /** The service requests run on, and the provider it was started for. */
  #inlineEdit: { providerId: ProviderId; service: InlineEditService };
  /** Removes the session's key listeners, including the review's Enter/Escape handling once installed. */
  private releaseKeyHandler: (() => void) | null = null;
  #hideSelectionHighlight: (() => void) | null = null;
  private selectionListener: ((e: Event) => void) | null = null;
  private instructionDraft = '';
  private inputPlaceholder: string | null = null;
  /** The provider the model chip shows; requests wait until its service runs. */
  private pickedProviderId: ProviderId;
  private inputResources: {
    container: HTMLElement;
    inputEl: HTMLInputElement;
    spinnerEl: HTMLElement;
    modelToolbarEl: HTMLElement;
    agentReplyEl: HTMLElement;
    dropdown: ComposerDropdownController;
    modelSelector: ModelSelector;
    menus: ToolbarMenuGroup;
    bindProvider(providerId: ProviderId): void;
    dispose(): void;
  } | null = null;
  /** This edit's model and effort; undefined follows the provider's saved selection. */
  private modelOverride: string | undefined;
  private reasoningOverride: string | undefined;
  private readonly effortReturnPoints = new Map<string, string>();
  private mentionDataProvider: VaultMentionDataProvider;
  private releaseMentionCacheEvents: (() => void) | null = null;
  private readonly previewScopes = new Map<HTMLElement, MarkdownRenderScope>();
  #phase: InlineEditPhase = { name: 'editing', proposal: null };

  get #isSettled(): boolean {
    return this.#phase.name === 'settled';
  }

  get #proposal(): InlineEditProposal | null {
    return this.#phase.name === 'settled' ? null : this.#phase.proposal;
  }

  private get inputEl(): HTMLInputElement | null {
    return this.inputResources?.inputEl ?? null;
  }

  private releaseEditorLifetime: (() => void) | null = null;

  constructor(
    private app: App,
    private host: FeatureHost,
    private component: Component,
    private editorView: EditorView,
    private editor: Editor,
    editContext: InlineEditContext,
    private notePath: string,
    private resolve: (result: InlineEditDecision) => void,
    providerContext: InlineEditProviderContext,
  ) {
    const { modelOverride, providerId, reasoningOverride } = providerContext;
    this.#inlineEdit = { providerId, service: ProviderRegistry.createInlineEditService(host.providerHost, providerId) };
    this.modelOverride = modelOverride;
    this.reasoningOverride = reasoningOverride;
    this.pickedProviderId = providerId;
    this.mentionDataProvider = new VaultMentionDataProvider(this.app, {
      onFileLoadError: () => {
        new Notice(t('inlineEdit.vaultFailed'));
      },
    });
    this.source = this.#readSource(editContext);
  }

  getOwnerDocument(): Document {
    return this.editorView.dom.ownerDocument ?? window.document;
  }

  /** Keep immutable document, coordinates and text from the same editor snapshot. */
  #readSource(context: InlineEditContext): InlineEditSource {
    const doc = this.editorView.state.doc;
    if (context.mode === 'cursor') {
      const { cursorContext } = context;
      const from = doc.line(cursorContext.line + 1).from + cursorContext.column;
      return { mode: 'cursor', cursorContext, doc, from, to: from };
    }
    const from = this.editor.getCursor('from');
    const to = this.editor.getCursor('to');
    return {
      mode: 'selection',
      doc,
      from: doc.line(from.line + 1).from + from.ch,
      to: doc.line(to.line + 1).from + to.ch,
      selectedText: this.editor.getSelection() || context.selectedText,
      startLine: from.line + 1,
    };
  }

  show() {
    this.releaseMentionCacheEvents ??= this.mentionDataProvider.register(this.app.vault);
    this.releaseEditorLifetime = onInlineEditEditorDestroyed(this.editorView, () => {
      this.#close('editor-destroyed');
    });
    if (this.editorView.state.field(inlineEditField, false) === undefined) {
      this.editorView.dispatch({
        effects: StateEffect.appendConfig.of(inlineEditField),
      });
    }

    this.#updateHighlight();

    if (this.source.mode === 'selection') {
      this.#attachSelectionListeners();
    }

    // !e.isComposing: skip during IME composition (Chinese, Japanese, Korean, etc.)
    // Bubble phase, so the instruction's suggestion menu and the model menu close on Escape first and
    // stop it there. The note editor's own keymap also handles Escape, so a handled event still rejects.
    const ownerDocument = this.getOwnerDocument();
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && this.isKeyboardEventInContext(e)) {
        this.reject();
      }
    };
    ownerDocument.addEventListener('keydown', onKeydown);
    this.releaseKeyHandler = () => ownerDocument.removeEventListener('keydown', onKeydown);
  }

  #updateHighlight() {
    const doc = this.editorView.state.doc;
    const line = doc.lineAt(this.source.from);
    const isInbetween = this.source.mode === 'cursor' && this.source.cursorContext.isInbetween;

    this.editorView.dispatch({
      effects: showInlineEdit.of({
        inputPos: isInbetween ? this.source.from : line.from,
        selFrom: this.source.from,
        selTo: this.source.to,
        widget: this,
        isInbetween,
      }),
    });
    this.#updateSelectionHighlight();
  }

  #updateSelectionHighlight(): void {
    if (this.source.mode === 'selection' && this.source.from !== this.source.to) {
      this.#hideSelectionHighlight = showSelectionHighlight(this.editorView, this.source.from, this.source.to);
    } else {
      this.#hideSelectionHighlight?.();
    }
  }

  #attachSelectionListeners() {
    this.#removeSelectionListeners();
    this.selectionListener = (e: Event) => {
      const target = e.target as Node | null;
      if (target && this.inputEl && (target === this.inputEl || this.inputEl.contains(target))) {
        return;
      }
      const prevFrom = this.source.from;
      const prevTo = this.source.to;
      const newSelection = this.editor.getSelection();
      if (newSelection && newSelection.length > 0) {
        this.source = this.#readSource(this.source);
        if (prevFrom !== this.source.from || prevTo !== this.source.to) {
          this.#updateHighlight();
        }
      }
    };
    this.editorView.dom.addEventListener('mouseup', this.selectionListener);
    this.editorView.dom.addEventListener('keyup', this.selectionListener);
  }

  destroyInputDOM(container: HTMLElement): void {
    if (this.inputResources?.container !== container) return;
    this.releasePreviews(container);
    const resources = this.inputResources;
    this.instructionDraft = resources.inputEl.value;
    this.inputResources = null;
    resources.dispose();
  }

  createInputDOM(): HTMLElement {
    if (this.inputResources) this.destroyInputDOM(this.inputResources.container);
    const ownerDocument = this.getOwnerDocument();
    const container = createDiv({ cls: 'claudian-inline-input-container' });

    // The widget root only spaces the card: Obsidian zeroes editor widget margins.
    const cardEl = container.createDiv({ cls: 'claudian-inline-composer' });
    const agentReplyEl = cardEl.createDiv({ cls: 'claudian-inline-agent-reply claudian-hidden' });

    const inputWrap = cardEl.createDiv({ cls: 'claudian-inline-input-wrap' });

    const inputEl = inputWrap.createEl('input', {
      cls: 'claudian-inline-input',
      attr: {
        type: 'text',
        'aria-label': this.source.mode === 'cursor' ? t('inlineEdit.insertLabel') : t('inlineEdit.editLabel'),
        placeholder: this.inputPlaceholder
          ?? (this.source.mode === 'cursor' ? t('inlineEdit.insertPlaceholder') : t('inlineEdit.editPlaceholder')),
        spellcheck: 'false',
      },
    });
    inputEl.value = this.instructionDraft;

    const spinnerEl = inputWrap.createDiv({ cls: 'claudian-inline-spinner claudian-hidden' });
    const modelToolbarEl = inputWrap.createDiv({ cls: 'claudian-input-toolbar claudian-inline-model-toolbar' });
    const menus = new ToolbarMenuGroup();
    // Obsidian clips editor widgets, so the open model menu floats in a layer outside the editor.
    const menuLayer = ownerDocument.body.createDiv({ cls: 'claudian-inline-menu-layer' });
    const modelSelector = new ModelSelector(modelToolbarEl, this.#modelPickerCallbacks(), menus, menuLayer);

    // The composer's commands and brand belong to the provider requests run on.
    const slashSource = new SlashCommandSource({
      includeBuiltIns: false,
      hiddenCommands: getHiddenCommandSet(this.host.settings),
    });
    let discovery: ReturnType<typeof createCatalogCommandDiscoveryStore> | null = null;
    const bindProvider = (providerId: ProviderId) => {
      container.dataset.provider = menuLayer.dataset.provider = providerId;
      slashSource.clearProviderCatalog();
      discovery?.invalidate();
      const catalog = ProviderWorkspaceRegistry.getIfInitialized(providerId)?.commandCatalog;
      if (catalog) {
        const { providerHost } = this.host;
        discovery = createCatalogCommandDiscoveryStore(
          catalog,
          discoverSessionlessCommands(providerHost, providerId),
          () => providerHost.executionLifecycleRegistry.getProviderCacheKey(providerId),
        );
        slashSource.setProviderCatalog(catalog.getDropdownConfig(), discovery);
      } else {
        discovery = null;
        slashSource.setProviderId(providerId);
      }
    };
    bindProvider(this.#inlineEdit.providerId);
    const mentionSource = new MentionSource({
      // Inline Edit resolves @mentions at send time from input text.
      getCachedVaultFolders: () => this.mentionDataProvider.getCachedVaultFolders(),
      getCachedVaultFiles: () => this.mentionDataProvider.getCachedVaultFiles(),
    });
    const dropdown = new ComposerDropdownController(
      ownerDocument.body,
      inputEl,
      [slashSource, mentionSource],
      { fixed: true },
    );
    const onKeydown = (event: KeyboardEvent) => this.handleKeydown(event);
    const onInput = () => {
      this.instructionDraft = inputEl.value;
      dropdown.handleInputChange();
    };
    inputEl.addEventListener('keydown', onKeydown);
    inputEl.addEventListener('input', onInput);
    const focusTimer = window.setTimeout(() => {
      // A model menu opened before this fires keeps focus; moving it would close the menu.
      const active = ownerDocument.activeElement;
      if (active && (container.contains(active) || menuLayer.contains(active))) return;
      inputEl.focus();
    }, 50);
    this.inputResources = {
      container,
      inputEl,
      modelToolbarEl,
      spinnerEl,
      agentReplyEl,
      dropdown,
      modelSelector,
      menus,
      bindProvider,
      dispose: () => {
        window.clearTimeout(focusTimer);
        menus.destroy();
        menuLayer.remove();
        inputEl.removeEventListener('keydown', onKeydown);
        inputEl.removeEventListener('input', onInput);
        dropdown.destroy();
        slashSource.destroy();
        mentionSource.destroy();
        discovery?.invalidate();
      },
    };
    this.#refreshControls();
    if (this.reply) this.#showAgentReply();
    return container;
  }

  #modelPickerCallbacks(): ModelPickerCallbacks {
    return {
      getEffortReturnPoints: () => this.effortReturnPoints,
      getSettings: () => this.#getModelPickerSettings(),
      getUIConfig: () => this.#getModelPickerUIConfig(),
      getCapabilities: () => ProviderRegistry.getCapabilities(this.pickedProviderId),
      getEnvironmentVariables: () => this.host.getActiveEnvironmentVariables(this.pickedProviderId),
      onModelChange: async (model) => {
        const providerId = this.#getModelProvider(model);
        if (!providerId) {
          new Notice(t('inlineEdit.modelUnavailable'));
          return;
        }
        // The chip shows the pick at once; another provider starts behind it.
        if (providerId !== this.pickedProviderId) {
          this.pickedProviderId = providerId;
          this.reasoningOverride = undefined;
        }
        this.modelOverride = model;
        // An effort the new model does not offer falls back to the saved one.
        const settings = this.#getModelPickerSettings();
        const offered = ProviderRegistry.getChatUIConfig(providerId)
          .getReasoningOptions(settings.model, settings)
          .some(option => option.value === this.reasoningOverride);
        if (!offered) {
          this.reasoningOverride = undefined;
        }
        this.#showPick();
        void this.#preparePickedModel(providerId, model);
        await this.#saveInlineEditDefault();
      },
      onEffortLevelChange: async (effort) => {
        this.reasoningOverride = effort;
        this.#showPick();
        await this.#saveInlineEditDefault();
      },
    };
  }

  /** The chip shows a pick at once; saving it as the inline default does not hold it back. */
  #showPick(): void {
    this.inputResources?.modelSelector.updateDisplay();
  }

  /** Until a request starts a conversation, the picker offers every enabled provider's models. */
  #getModelPickerUIConfig(): ProviderChatUIConfig {
    const uiConfig = ProviderRegistry.getChatUIConfig(this.pickedProviderId);
    if (this.#inlineEdit.service.isConversing) return uiConfig;
    return { ...uiConfig, getModelOptions: () => this.#getProviderPickerModelOptions() };
  }

  #getProviderPickerModelOptions(): ProviderUIOption[] {
    return getProviderPickerModelOptions(providerId => getInlineModelOptionSettings(this.host, providerId));
  }

  /** A conversation keeps its provider; before one, the model's provider resolves as in a new chat. */
  #getModelProvider(model: string): ProviderId | null {
    if (this.#inlineEdit.service.isConversing) return this.pickedProviderId;
    return getEnabledProviderForModel(model, this.host.settings);
  }

  /**
   * Starts a picked provider ahead of the request, then lets it fetch metadata the model needs, such
   * as its effort levels, as chat does.
   */
  async #preparePickedModel(providerId: ProviderId, model: string): Promise<void> {
    if (!await this.#runPickedProvider()) return;
    try {
      await ProviderRegistry.getChatUIConfig(providerId).prepareModelMetadata?.(
        model,
        getProviderSettingsSnapshotWithModel({ ...this.host.settings }, providerId, model),
        { plugin: this.host.providerHost },
      );
    } catch {
      // Metadata is opportunistic; the request still runs with the efforts already known.
      return;
    }
    if (!this.#isSettled) this.inputResources?.modelSelector.updateDisplay();
  }

  /**
   * Switch commands and branding in place so provider startup keeps the open picker and focus.
   * Follows the chip if it changes meanwhile; false when the provider cannot start.
   */
  async #runPickedProvider(): Promise<boolean> {
    const providerId = this.pickedProviderId;
    if (providerId === this.#inlineEdit.providerId) return true;
    // The registry shares a start in flight and retries a failed one.
    const started = await this.#startProvider(providerId);
    if (this.#isSettled) return false;
    if (providerId !== this.pickedProviderId) return this.#runPickedProvider();
    if (!started) return false;
    if (providerId !== this.#inlineEdit.providerId) {
      this.#inlineEdit.service.end();
      this.#inlineEdit = { providerId, service: ProviderRegistry.createInlineEditService(this.host.providerHost, providerId) };
      this.inputResources?.bindProvider(providerId);
    }
    return true;
  }

  async #startProvider(providerId: ProviderId): Promise<boolean> {
    try {
      await ProviderWorkspaceRegistry.ensureInitialized(this.host.providerHost, providerId);
      return true;
    } catch {
      if (!this.#isSettled && providerId === this.pickedProviderId) {
        new Notice(t('inlineEdit.providerFailed', { provider: ProviderRegistry.getProviderDisplayName(providerId) }));
      }
      return false;
    }
  }

  /** A choice on the chip becomes the model later inline edits start from; chat keeps its own. */
  async #saveInlineEditDefault(): Promise<void> {
    const { model, reasoning } = this.#getModelPickerSettings();
    if (!model) return;
    const selection = {
      providerId: this.pickedProviderId,
      model,
      ...(reasoning ? { reasoning } : {}),
    };
    await this.host.mutateSettings((settings) => {
      settings.inlineEditModel = selection;
    });
  }

  /**
   * The model and effort this edit runs with: the provider's saved selection projected with the chip's
   * choices. The chip displays it, requests send it and the inline default saves it; nothing else may
   * derive a model or effort.
   */
  #getModelPickerSettings(): ModelPickerSettings {
    const snapshot = getProviderSettingsSnapshotWithModel(
      { ...this.host.settings },
      this.pickedProviderId,
      this.modelOverride,
    );
    const model = typeof snapshot.model === 'string' ? snapshot.model : '';
    const offersReasoning = ProviderRegistry.getChatUIConfig(this.pickedProviderId)
      .getReasoningOptions(model, snapshot).length > 0;
    const reasoning = this.reasoningOverride
      ?? (typeof snapshot.effortLevel === 'string' ? snapshot.effortLevel : null);
    return { ...snapshot, model, reasoning: offersReasoning && reasoning ? reasoning : null };
  }

  /** While a request runs, a spinner takes the model chip's place. */
  #refreshControls(): void {
    if (this.preview) this.preview.accept.disabled = !this.#reviewableProposal;
    const generating = this.#phase.name === 'generating';
    if (!this.inputResources) return;
    const { inputEl, menus, spinnerEl, modelToolbarEl } = this.inputResources;
    inputEl.disabled = generating;
    if (generating) menus.closeOpenMenu();
    spinnerEl.toggleClass('claudian-hidden', !generating);
    modelToolbarEl.toggleClass('claudian-hidden', generating);
  }

  destroyDiffPreviewDOM(container: HTMLElement): void {
    this.releasePreviews(container);
    if (this.preview?.container === container) this.preview = null;
  }

  private releasePreviews(container?: HTMLElement): void {
    for (const [element, scope] of this.previewScopes) {
      if (container && element !== container && !container.contains(element)) continue;
      this.previewScopes.delete(element);
      this.component.removeChild(scope);
    }
  }

  createDiffPreviewDOM(diffOps: DiffOp[]): HTMLElement {
    const previewEl = createDiv({ cls: 'claudian-inline-diff-preview' });

    const bodyEl = previewEl.createDiv({ cls: 'claudian-inline-diff-preview-body markdown-rendered' });

    const actionsEl = previewEl.createDiv({ cls: 'claudian-inline-preview-actions' });
    actionsEl.setAttribute('role', 'toolbar');
    actionsEl.setAttribute('aria-label', t('inlineEdit.actionsLabel'));
    const statsEl = actionsEl.createDiv({ cls: 'claudian-inline-diff-stats' });
    const removed = countDiffLines(diffOps, 'delete');
    const added = countDiffLines(diffOps, 'insert');
    if (removed > 0) statsEl.createSpan({ cls: 'claudian-inline-diff-stat-del', text: `−${removed}` });
    if (added > 0) statsEl.createSpan({ cls: 'claudian-inline-diff-stat-ins', text: `+${added}` });
    statsEl.createSpan({ text: t(removed + added === 1 ? 'inlineEdit.lineOne' : 'inlineEdit.lineOther') });
    actionsEl.appendChild(this.#createPreviewActionButton(t('inlineEdit.reject'), 'reject', 'Esc', () => this.reject()));
    const accept = actionsEl.appendChild(this.#createPreviewActionButton(t('inlineEdit.accept'), 'accept', '↵', () => this.accept()));
    this.preview = { container: previewEl, accept };
    accept.disabled = !this.#reviewableProposal;

    void this.#renderMarkdownDiffPreview(bodyEl, diffOps);
    return previewEl;
  }

  #createPreviewActionButton(
    label: string,
    variant: 'accept' | 'reject',
    keyHint: string,
    onClick: () => void
  ): HTMLButtonElement {
    const button = createEl('button', {
      cls: `claudian-inline-preview-action ${variant}`,
      text: label,
      attr: {
        type: 'button',
        'aria-label': t(variant === 'accept' ? 'inlineEdit.acceptLabel' : 'inlineEdit.rejectLabel'),
        'aria-keyshortcuts': variant === 'accept' ? 'Enter' : 'Escape',
      },
    });
    button.createEl('kbd', { cls: 'claudian-inline-preview-key', text: keyHint, attr: { 'aria-hidden': 'true' } });
    button.addEventListener('click', (event: MouseEvent) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      onClick();
    });
    return button;
  }

  async #renderMarkdownPreview(container: HTMLElement, markdown: string, owner = container): Promise<void> {
    this.releasePreviews(owner);
    const scope = new MarkdownRenderScope();
    this.previewScopes.set(owner, scope);
    scope.register(() => {
      if (this.previewScopes.get(owner) === scope) this.previewScopes.delete(owner);
    });
    this.component.addChild(scope);
    scope.load();
    scope.register(registerFileLinkHandler(this.app, owner, this.notePath));
    await renderInlineEditMarkdownPreview({
      app: this.app,
      component: scope,
      container,
      markdown,
      sourcePath: this.notePath,
      mediaFolder: this.host.settings?.mediaFolder ?? '',
    });
  }

  async #renderMarkdownDiffPreview(container: HTMLElement, diffOps: DiffOp[]): Promise<void> {
    container.empty();
    const rendered = new Map<DiffOp['type'], HTMLElement>();
    for (const document of buildMarkdownDiffDocuments(diffOps)) {
      if (this.#isSettled || !this.preview?.container.contains(container)) return;
      if (!document.markdown) continue;

      const opEl = container.createDiv({ cls: `claudian-diff-block ${getDiffBlockClass(document.type)}` });
      await this.#renderMarkdownPreview(opEl, document.markdown);
      rendered.set(document.type, opEl);
    }
    const deleted = rendered.get('delete'), inserted = rendered.get('insert');
    if (deleted && inserted && !this.#isSettled && this.preview?.container.contains(container)) {
      highlightRenderedTextChanges(deleted, inserted);
    }
  }

  private async generate(): Promise<void> {
    if (this.#phase.name !== 'editing' || !this.inputResources) return;
    const { proposal } = this.#phase;
    const userMessage = this.inputResources.inputEl.value.trim();
    if (!userMessage) return;
    if (!this.#isSourceUnchanged()) {
      this.#rejectStaleSource();
      return;
    }
    this.#phase = { name: 'generating', proposal };

    this.#removeSelectionListeners();

    this.#refreshControls();

    let result;
    try {
      // A provider picked just before submitting runs the request once it has started.
      const running = await this.#runPickedProvider();
      if (this.#isSettled) return;
      if (!running) {
        // Its start failed with a notice; the instruction stays for a retry.
        if (this.source.mode === 'selection' && !proposal) this.#attachSelectionListeners();
        return;
      }
      if (!this.#isSourceUnchanged()) {
        this.#rejectStaleSource();
        return;
      }
      // Slash commands stay in the instruction for the provider to handle.
      // The request runs with exactly what the model chip shows.
      const { model, reasoning } = this.#getModelPickerSettings();
      result = await this.#inlineEdit.service.send(this.#buildRequest(userMessage), {
        model: model || undefined,
        reasoning,
      });
    } catch (error) {
      if (!this.#isSettled) {
        if (!this.#isSourceUnchanged()) this.#rejectStaleSource();
        else this.#handleError(error instanceof Error ? error.message : t('inlineEdit.retryFallback'));
      }
      return;
    } finally {
      if (!this.#isSettled) {
        this.#phase = { name: 'editing', proposal };
        this.#refreshControls();
      }
    }

    if (this.#isSettled) {
      return;
    }
    if (!this.#isSourceUnchanged()) {
      this.#rejectStaleSource();
      return;
    }

    if (!result.success) {
      this.#handleError(result.error || t('inlineEdit.retryFallback'));
      return;
    }
    if ('clarification' in result) {
      this.#showReply(userMessage, result.clarification);
      return;
    }
    // The source mode determines whether accepting inserts or replaces, regardless of the model wrapper.
    const proposedText = 'editedText' in result ? result.editedText : result.insertedText;
    if (this.source.mode === 'cursor') {
      const text = normalizeInsertionText(proposedText);
      this.#showProposal({ text, diffOps: [{ type: 'insert', text }] });
    } else {
      this.#showProposal({
        text: proposedText,
        diffOps: computeMarkdownDiff(this.source.selectedText, proposedText),
      });
    }
  }

  #buildRequest(instruction: string): InlineEditRequest {
    const contextFiles = resolveContextFiles(instruction, () => this.mentionDataProvider.getCachedVaultFiles());
    if (this.source.mode === 'cursor') {
      return {
        mode: 'cursor',
        instruction,
        notePath: this.notePath,
        cursorContext: this.source.cursorContext,
        contextFiles,
      };
    }
    return {
      mode: 'selection',
      instruction,
      notePath: this.notePath,
      selectedText: this.source.selectedText,
      startLine: this.source.startLine,
      lineCount: this.source.selectedText.split(/\r?\n/).length,
      contextFiles,
    };
  }

  /** A text reply replaces the previous one; a proposal under review stays pending. */
  #showReply(instruction: string, markdown: string): void {
    this.#clearInstruction(this.#proposal ? t('inlineEdit.followUpPlaceholder') : t('inlineEdit.replyPlaceholder'));
    this.reply = { instruction, markdown };
    this.#showAgentReply();
    this.inputEl?.focus();
  }

  /** A new proposal replaces the one under review, and the reply about it; the composer stays above it. */
  #showProposal(proposal: InlineEditProposal): void {
    const firstProposal = this.#proposal === null;
    this.#phase = { name: 'editing', proposal };
    this.reply = null;
    this.#clearInstruction(t('inlineEdit.followUpPlaceholder'));
    this.#render();
    if (firstProposal) this.#installReviewKeyHandler();
  }

  #clearInstruction(placeholder: string): void {
    this.instructionDraft = '';
    this.inputPlaceholder = placeholder;
    if (!this.inputEl) return;
    this.inputEl.disabled = false;
    this.inputEl.value = '';
    this.inputEl.placeholder = placeholder;
  }

  /** Shows the reply under the instruction it answers; a slower earlier render never overwrites it. */
  #showAgentReply(): void {
    const replyEl = this.inputResources?.agentReplyEl;
    const reply = this.reply;
    if (!replyEl || !reply) return;
    const renderedEl = createDiv();
    replyEl.removeClass('claudian-hidden');
    replyEl.empty();
    void this.#renderMarkdownPreview(renderedEl, reply.markdown, replyEl).then(() => {
      if (reply !== this.reply || replyEl !== this.inputResources?.agentReplyEl) return;
      const instructionEl = createEl('p', { cls: 'claudian-inline-reply-instruction', text: reply.instruction });
      replyEl.replaceChildren(instructionEl, ...Array.from(renderedEl.childNodes));
    });
  }

  /** Shows the composer alone while instructions are drafted, or above the proposal under review. */
  #render(): void {
    const proposal = this.#proposal;
    if (!proposal) {
      this.#updateHighlight();
      return;
    }
    this.#hideSelectionHighlight?.();
    this.editorView.dispatch({
      effects: showReview.of({
        hidden: this.source.mode === 'selection' ? { from: this.source.from, to: this.source.to } : null,
        diffOps: proposal.diffOps,
        previewPos: this.editorView.state.doc.lineAt(this.source.from).from,
        widget: this,
      }),
    });
  }

  #handleError(errorMessage: string) {
    this.inputPlaceholder = errorMessage;
    if (!this.inputEl) return;
    this.inputEl.disabled = false;
    this.inputEl.placeholder = errorMessage;
    // Until a proposal or a conversation pins the source, the edit follows the selection again.
    if (!this.#proposal && !this.#inlineEdit.service.isConversing) {
      this.source = this.#readSource(this.source);
      this.#updateHighlight();
      this.#attachSelectionListeners();
    }
    this.inputEl.focus();
  }

  /**
   * Window capture runs ahead of CodeMirror, which would insert a newline on Enter and so turn the
   * accept into a stale-source rejection, and ahead of Obsidian's keymap, which handles Escape. In the
   * composer, plain Enter sends a follow-up and Escape rejects on bubbling, after its menus close.
   */
  #installReviewKeyHandler() {
    const releaseEditingKeys = this.releaseKeyHandler;
    const keyTarget = this.getOwnerDocument().defaultView ?? window;
    const onKeydown = (e: KeyboardEvent) => {
      if (e.isComposing || (e.key !== 'Enter' && e.key !== 'Escape') || !this.isKeyboardEventInContext(e)) return;
      const target = e.target as Node;
      const inComposer = this.inputResources?.container.contains(target) === true;
      const modEnter = e.key === 'Enter' && (e.ctrlKey || e.metaKey);
      // Only enabled controls keep native Enter activation. A disabled Accept must not pass it to the editor.
      const previewControl = this.preview?.container.contains(target)
        && !(this.preview.accept.contains(target) && this.preview.accept.disabled);
      if ((inComposer && !modEnter) || (e.key === 'Enter' && !modEnter && previewControl)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') this.reject();
      // While a follow-up runs, Enter neither accepts the proposal it may replace nor edits the source.
      else this.accept();
    };
    keyTarget.addEventListener('keydown', onKeydown, true);
    this.releaseKeyHandler = () => {
      releaseEditingKeys?.();
      keyTarget.removeEventListener('keydown', onKeydown, true);
    };
  }

  get #reviewableProposal(): InlineEditProposal | null {
    return this.#phase.name === 'editing' ? this.#phase.proposal : null;
  }

  accept() {
    const proposal = this.#reviewableProposal;
    if (!proposal) return;
    if (!this.#isSourceUnchanged()) {
      this.#rejectStaleSource();
      return;
    }
    // Convert CM6 positions back to Obsidian Editor positions
    const doc = this.editorView.state.doc;
    const fromLine = doc.lineAt(this.source.from);
    const toLine = doc.lineAt(this.source.to);
    const from = { line: fromLine.number - 1, ch: this.source.from - fromLine.from };
    const to = { line: toLine.number - 1, ch: this.source.to - toLine.from };

    this.#phase = { name: 'settled' };
    this.cleanup();
    this.editor.replaceRange(proposal.text, from, to);
    this.#focusEditor();
    this.resolve({ decision: 'accept', editedText: proposal.text });
  }

  reject() {
    if (this.#isSettled) {
      return;
    }
    this.#phase = { name: 'settled' };
    this.cleanup();
    this.#focusEditor();
    this.resolve({ decision: 'reject' });
  }

  /** Ends ownership without restoring selection or stealing focus during teardown. */
  close(): void {
    this.#close('owner-closed');
  }

  #close(reason: 'owner-closed' | 'editor-destroyed'): void {
    if (this.#isSettled) return;
    this.#phase = { name: 'settled' };
    this.cleanup({ editorDestroyed: reason === 'editor-destroyed' });
    this.resolve({ decision: 'reject' });
  }

  #removeSelectionListeners() {
    if (this.selectionListener) {
      this.editorView.dom.removeEventListener('mouseup', this.selectionListener);
      this.editorView.dom.removeEventListener('keyup', this.selectionListener);
      this.selectionListener = null;
    }
  }

  private cleanup(options?: { editorDestroyed?: boolean }) {
    this.releaseMentionCacheEvents?.();
    this.releaseMentionCacheEvents = null;
    this.releasePreviews();
    this.releaseEditorLifetime?.();
    this.releaseEditorLifetime = null;
    this.#inlineEdit.service.end();
    this.#removeSelectionListeners();
    this.releaseKeyHandler?.();
    this.releaseKeyHandler = null;
    if (this.inputResources) this.destroyInputDOM(this.inputResources.container);

    if (options?.editorDestroyed) return;
    this.editorView.dispatch({
      effects: hideInlineEdit.of(null),
    });
    this.#hideSelectionHighlight?.();
  }

  #isSourceUnchanged(): boolean {
    return this.editorView.state.doc === this.source.doc;
  }

  #rejectStaleSource(): void {
    if (this.#isSettled) {
      return;
    }
    new Notice(t('inlineEdit.stale'));
    this.#phase = { name: 'settled' };
    this.cleanup();
    this.#focusEditor();
    this.resolve({ decision: 'reject' });
  }

  /** Keys aimed at the editor, this widget, or nowhere: a disabled or replaced input leaves focus on the body. */
  private isKeyboardEventInContext(event: KeyboardEvent): boolean {
    const target = event.target as Node | null;
    if (!target) {
      return false;
    }
    return target === this.getOwnerDocument().body
      || this.inputResources?.container.contains(target) === true
      || this.preview?.container.contains(target) === true
      || target === this.editorView.dom
      || this.editorView.dom.contains(target);
  }

  #focusEditor(): void {
    this.editorView.focus();
  }

  private handleKeydown(e: KeyboardEvent) {
    if (this.inputResources?.dropdown.handleKeydown(e)) {
      // An Escape that closed the suggestion menu ends there instead of also rejecting the edit.
      if (e.key === 'Escape') e.stopPropagation();
      return;
    }

    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    // Under review, Enter on an empty composer accepts; anything typed is a follow-up.
    if (this.#proposal && !this.inputEl?.value.trim()) {
      this.accept();
      return;
    }
    void this.generate();
  }
}
