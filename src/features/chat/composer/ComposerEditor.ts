import { defaultKeymap, history, historyKeymap, insertNewline } from '@codemirror/commands';
import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, StateField, type Text, Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, placeholder, WidgetType } from '@codemirror/view';
import { type App, type Component, MarkdownRenderer, setIcon } from 'obsidian';

import type { ProviderCommandKind } from '@/core/providers/commands/ProviderCommandEntry';
import { type ComposerMention, findComposerMentions } from '@/features/chat/composer/composerMentions';
import { findComposerWikilinks } from '@/features/chat/composer/composerWikilinks';
import { t } from '@/i18n/i18n';
import { MarkdownRenderScope } from '@/shared/components/MarkdownRenderScope';
import type { ComposerCommandResolver, ComposerInputElement } from '@/shared/composer-dropdown/types';
import { registerFileLinkHandler } from '@/utils/fileLink';
import { createMarkdownTextTokenFilter, type MarkdownTextTokenFilter } from '@/utils/markdownTextTokens';

const refreshLinks = StateEffect.define<null>();
const programmatic = Annotation.define<boolean>();
const INPUT_RELATIONSHIP_ATTRIBUTES = ['aria-autocomplete', 'aria-activedescendant', 'aria-controls', 'aria-haspopup'];

class WikilinkWidget extends WidgetType {
  // CodeMirror can keep a DOM node while replacing its equivalent WidgetType.
  private static readonly renders = new WeakMap<HTMLElement, MarkdownRenderScope>();

  constructor(
    private readonly markdown: string,
    private readonly app: App,
    private readonly component: Component,
    private readonly revision: number,
  ) {
    super();
  }

  eq(other: WikilinkWidget): boolean {
    return this.markdown === other.markdown && this.revision === other.revision;
  }

  toDOM(view: EditorView): HTMLElement {
    const ownerWindow = view.dom.ownerDocument.win as Window & { createSpan: typeof createSpan };
    const el = ownerWindow.createSpan();
    el.className = 'claudian-composer-wikilink markdown-rendered';
    el.contentEditable = 'false';
    const scope = this.component.addChild(new MarkdownRenderScope());
    scope.load();
    WikilinkWidget.renders.set(el, scope);
    void MarkdownRenderer.render(this.app, this.markdown, el, '', scope).then(() => {
      if (el.isConnected) view.requestMeasure();
    }).catch(() => { el.textContent = this.markdown; });
    return el;
  }

  override destroy(dom: HTMLElement): void {
    const scope = WikilinkWidget.renders.get(dom);
    if (!scope) return;
    WikilinkWidget.renders.delete(dom);
    this.component.removeChild(scope);
    scope.unload();
  }
}

function createChip(view: EditorView, cls: string, label: string, icon: string | null, text: string): HTMLElement {
  const ownerWindow = view.dom.ownerDocument.win as Window & { createSpan: typeof createSpan };
  const el = ownerWindow.createSpan();
  el.className = `claudian-composer-chip ${cls}`;
  el.contentEditable = 'false';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', label);
  if (icon) setIcon(el.createSpan({ cls: 'claudian-composer-chip-icon' }), icon);
  el.append(view.dom.ownerDocument.createTextNode(text));
  return el;
}

class MentionWidget extends WidgetType {
  constructor(private readonly title: string, private readonly target: ComposerMention['target']) { super(); }

  eq(other: MentionWidget): boolean {
    return this.title === other.title && this.target === other.target;
  }

  toDOM(view: EditorView): HTMLElement {
    if (this.target === 'profile') {
      return createChip(view, 'claudian-composer-profile', t('chat.sessionTools.profileMention', { name: this.title }), 'user-round', this.title);
    }
    return createChip(view, 'claudian-composer-session', `Session: ${this.title}`, 'message-circle-more', this.title);
  }
}

class CommandWidget extends WidgetType {
  constructor(private readonly token: string, private readonly kind: ProviderCommandKind) { super(); }

  eq(other: CommandWidget): boolean {
    return this.token === other.token && this.kind === other.kind;
  }

  toDOM(view: EditorView): HTMLElement {
    if (this.kind === 'skill') {
      const name = this.token.slice(1);
      return createChip(view, 'claudian-composer-skill', `Skill: ${name}`, 'zap', name);
    }
    const el = createChip(view, 'claudian-composer-command', `Command: ${this.token}`, null, this.token.slice(1));
    el.prepend(el.createSpan({ cls: 'claudian-composer-command-prefix', text: this.token[0] }));
    return el;
  }
}

interface ComposerCommandToken {
  index: number;
  fullMatch: string;
  kind: ProviderCommandKind;
}

type ComposerToken = ComposerMention | ReturnType<typeof findComposerWikilinks>[number] | ComposerCommandToken;

/** Scans that depend only on the document text, so selection-only and refresh transactions reuse them. */
interface DocumentTokens {
  /** CodeMirror documents are immutable; identity marks a text change. */
  readonly doc: Text;
  readonly text: string;
  /** Shares one Markdown parse among every token kind of this text. */
  readonly filter: MarkdownTextTokenFilter;
  /** Mentions, then wikilinks: the resolver-independent tokens, in precedence order. */
  readonly textTokens: readonly ComposerToken[];
  readonly commandCandidates: ReadonlyArray<{ index: number; fullMatch: string }>;
}

function scanDocument(doc: Text): DocumentTokens {
  const text = doc.toString();
  const filter = createMarkdownTextTokenFilter(text);
  return {
    doc, text, filter,
    textTokens: [...findComposerMentions(text, filter), ...findComposerWikilinks(text, filter)],
    commandCandidates: [...text.matchAll(/(?<=^|\s)[^\s\w]\S*(?=\s|$)/g)]
      .map(match => ({ index: match.index, fullMatch: match[0] })),
  };
}

function isChipRange(decorations: DecorationSet, from: number, to: number): boolean {
  let found = false;
  decorations.between(from, to, (start, end) => { found ||= start === from && end === to; });
  return found;
}

/**
 * A token becomes a chip once whitespace completes it, so the one being typed stays editable text.
 * An existing chip stays one when that whitespace is removed, until the token itself changes.
 */
function findComposerCommands(
  document: DocumentTokens, resolve: ComposerCommandResolver | null, wasChip: (from: number, to: number) => boolean,
): ComposerCommandToken[] {
  if (!resolve) return [];
  return document.filter(document.commandCandidates.flatMap(match => {
    const end = match.index + match.fullMatch.length;
    if (end === document.text.length && !wasChip(match.index, end)) return [];
    const kind = resolve(match.fullMatch, match.index === 0);
    return kind ? [{ index: match.index, fullMatch: match.fullMatch, kind }] : [];
  }));
}

export interface ComposerEditorElement extends ComposerInputElement {
  /** Unlike the ordered input offsets, these preserve the direction of a selection. */
  selection: { readonly anchor: number; readonly head: number };
}

/** Owns the editable Markdown document; wikilink presentation is derived from its text. */
export class ComposerEditor {
  readonly element: ComposerEditorElement;
  private mount:
    | { phase: 'preview'; state: EditorState }
    | { phase: 'editing'; view: EditorView; inputPending: boolean }
    | { phase: 'destroyed'; state: EditorState; textbox: HTMLElement };
  private readonly historyConfig = new Compartment();
  private readonly placeholderConfig = new Compartment();
  private placeholderText = t('chat.composer.placeholder');
  private accessibleName = t('chat.composer.message');
  private ghostText: string | null = null;
  private linkRevision = 0;
  private commandResolver: ComposerCommandResolver | null = null;
  private documentTokens: DocumentTokens | null = null;
  private readonly removeFileLinkHandler: () => void;
  private readonly removeWindowMigrationHandler: () => void;

  constructor(parent: HTMLElement, private readonly app: App, private readonly component: Component) {
    const host = parent.createDiv({
      cls: 'claudian-input claudian-composer-editor',
      attr: { role: 'textbox', 'aria-label': this.accessibleName, 'aria-multiline': 'true', tabindex: '0', dir: 'auto' },
    });
    this.element = host as unknown as ComposerEditorElement;
    this.removeFileLinkHandler = registerFileLinkHandler(app, host);
    const decorations = StateField.define<DecorationSet>({
      create: state => this.decorate(state, Decoration.none),
      update: (value, transaction) => this.decorate(transaction.state, value.map(transaction.changes)),
      provide: field => EditorView.decorations.from(field),
    });
    const state = EditorState.create({
      extensions: [
        decorations, this.historyConfig.of(history()),
        keymap.of([
          { key: 'Enter', run: insertNewline, shift: insertNewline },
          { key: 'Backspace', run: view => {
            const { main, ranges } = view.state.selection;
            if (!main.empty || ranges.length !== 1) return false;
            let chipStart: number | null = null;
            view.state.field(decorations).between(main.head, main.head, (from, to) => {
              if (to === main.head) chipStart = from;
            });
            if (chipStart === null) return false;
            view.dispatch({
              changes: { from: chipStart, to: main.head },
              selection: { anchor: chipStart },
              userEvent: 'delete.backward',
            });
            return true;
          } },
          ...historyKeymap, ...defaultKeymap,
        ]),
        EditorView.lineWrapping,
        this.placeholderConfig.of(placeholder(this.placeholderText)),
        // CodeMirror turns off native spellcheck and autocorrect, which also disables macOS text replacements.
        EditorView.contentAttributes.of(() => ({
          'aria-label': this.accessibleName, 'aria-multiline': 'true', role: 'textbox', spellcheck: 'true', autocorrect: 'on',
        })),
        EditorView.contentAttributes.of(view => {
          const description = this.ghostDescription(view.state.doc.length);
          return description ? { 'aria-description': description } : null;
        }),
        EditorView.domEventHandlers({ input: event => { event.stopPropagation(); return false; } }),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.every(transaction => transaction.annotation(programmatic))) {
            this.scheduleInput();
          }
        }),
      ],
    });
    this.mount = { phase: 'preview', state };
    Object.defineProperties(host, {
      value: {
        get: () => this.state.doc.toString(),
        set: (value: string) => {
          // A replacement starts a new draft with its own undo history.
          const changes = this.state.changes({ from: 0, to: this.state.doc.length, insert: value });
          this.apply(this.state.update({
            changes,
            selection: { anchor: changes.newLength },
            effects: this.historyConfig.reconfigure([]),
            annotations: [programmatic.of(true), Transaction.addToHistory.of(false)],
          }));
          this.apply(this.state.update({ effects: this.historyConfig.reconfigure(history()) }));
        },
      },
      selection: {
        get: () => this.state.selection.main,
        set: ({ anchor, head }: ComposerEditorElement['selection']) => this.setSelection(anchor, head),
      },
      selectionStart: {
        get: () => this.state.selection.main.from,
        set: (value: number) => this.setSelection(value, Math.max(value, this.state.selection.main.to)),
      },
      selectionEnd: {
        get: () => this.state.selection.main.to,
        set: (value: number) => this.setSelection(Math.min(value, this.state.selection.main.from), value),
      },
      placeholder: {
        get: () => this.placeholderText,
        set: (value: string) => {
          this.placeholderText = value;
          this.refreshPlaceholder();
        },
      },
    });
    // CodeMirror owns composition state; `composing` stays false until the composition's first change.
    this.element.isComposing = () => this.view?.compositionStarted ?? false;
    this.element.setGhostText = text => {
      if (this.ghostText === text) return;
      this.ghostText = text;
      this.refreshPlaceholder();
    };
    this.element.setAccessibleName = name => {
      this.accessibleName = name ?? t('chat.composer.message');
      this.element.setAttribute('aria-label', this.accessibleName);
      // The mounted textbox reads its attributes again on each update.
      this.apply(this.state.update({}));
    };
    this.element.replaceText = (from, to, text) => {
      const change = this.state.changes({ from, to, insert: text });
      this.apply(this.state.update({
        changes: change,
        selection: { anchor: change.mapPos(to, 1) },
        annotations: programmatic.of(true),
        userEvent: 'input.complete',
      }));
    };
    this.element.setCommandResolver = resolver => {
      this.commandResolver = resolver;
      this.refreshLinks();
    };
    this.element.isChipRange = (from, to) => isChipRange(this.state.field(decorations), from, to);
    this.element.getAccessibleTextbox = () => this.textbox;
    this.element.isCaretOnEdgeRow = direction => {
      const view = this.view;
      if (!view) return null;
      const caret = view.state.selection.main;
      const caretRect = view.coordsAtPos(caret.head, caret.assoc < 0 ? -1 : 1);
      const edgeRect = direction === 'up' ? view.coordsAtPos(0, 1) : view.coordsAtPos(view.state.doc.length, -1);
      if (!caretRect || !edgeRect || caretRect.bottom <= caretRect.top || edgeRect.bottom <= edgeRect.top) return null;
      return direction === 'up' ? caretRect.top < edgeRect.bottom : caretRect.bottom > edgeRect.top;
    };
    host.setAttribute('data-placeholder', this.placeholderText);
    host.addEventListener('focusin', this.onFocusIn);
    // CodeMirror resolves its root document once; a tab moved to a pop-out keeps the old one, so focus and
    // selection writes would target the wrong window.
    this.removeWindowMigrationHandler = host.onWindowMigrated(win => this.view?.setRoot(win.document));
  }

  private get state(): EditorState {
    return this.mount.phase === 'editing' ? this.mount.view.state : this.mount.state;
  }

  private get view(): EditorView | null {
    return this.mount.phase === 'editing' ? this.mount.view : null;
  }

  /** Popup teardown still needs the original textbox after CodeMirror has unmounted. */
  private get textbox(): HTMLElement {
    if (this.mount.phase === 'destroyed') return this.mount.textbox;
    return this.view?.contentDOM ?? this.element;
  }

  refreshLinks(): void {
    if (this.mount.phase === 'destroyed') return;
    this.linkRevision++;
    this.apply(this.state.update({ effects: refreshLinks.of(null) }));
  }

  private refreshPlaceholder(): void {
    const text = this.ghostText ?? this.placeholderText;
    this.element.setAttribute('data-placeholder', text);
    this.apply(this.state.update({
      effects: this.placeholderConfig.reconfigure(placeholder(this.ghostText ? this.createGhostContent(this.ghostText) : text)),
    }));
  }

  private ghostDescription(docLength: number): string | null {
    return this.ghostText && docLength === 0 ? `${this.ghostText}. ${t('chat.promptSuggestionHint')}` : null;
  }

  /** Until the editor mounts on first focus, the host is the textbox and carries the description itself. */
  private syncHostDescription(): void {
    const description = this.view ? null : this.ghostDescription(this.state.doc.length);
    if (description) this.element.setAttribute('aria-description', description);
    else this.element.removeAttribute('aria-description');
  }

  /** CodeMirror hides the placeholder from assistive tech; the content `aria-description` announces it. */
  private createGhostContent(text: string): HTMLElement {
    const content = createSpan({ cls: 'claudian-prompt-suggestion' });
    content.createSpan({ cls: 'claudian-prompt-suggestion-text', text });
    content.append(' ');
    content.createSpan({ cls: 'claudian-prompt-suggestion-hint', text: `(${t('chat.promptSuggestionHint')})` });
    return content;
  }

  destroy(): void {
    const view = this.view;
    this.mount = { phase: 'destroyed', state: this.state, textbox: this.textbox };
    this.element.removeEventListener('focusin', this.onFocusIn);
    this.removeWindowMigrationHandler();
    this.removeFileLinkHandler();
    view?.destroy();
  }

  // Chromium skips the `focus` event's `focusin` when the handler moves focus,
  // which would hide this handoff from ancestors that track focus transitions.
  private readonly onFocusIn = (event: FocusEvent): void => {
    if (this.mount.phase === 'destroyed') return;
    if (event.target !== this.element) return;
    if (this.mount.phase === 'preview') {
      this.element.replaceChildren();
      this.element.removeAttribute('role');
      this.element.removeAttribute('aria-multiline');
      this.element.setAttribute('tabindex', '-1');
      const view = new EditorView({ state: this.state, parent: this.element });
      this.mount = { phase: 'editing', view, inputPending: false };
      this.syncHostDescription();
      // Popups opened before mount keep their relationships on the new textbox.
      for (const attribute of INPUT_RELATIONSHIP_ATTRIBUTES) {
        const value = this.element.getAttribute(attribute);
        this.element.removeAttribute(attribute);
        if (value !== null) view.contentDOM.setAttribute(attribute, value);
      }
    }
    this.mount.view.focus();
  };

  private findTokens(doc: Text, previous: DecorationSet): ComposerToken[] {
    if (this.documentTokens?.doc !== doc) this.documentTokens = scanDocument(doc);
    const document = this.documentTokens;
    const tokens: ComposerToken[] = [];
    const wasChip = (from: number, to: number) => isChipRange(previous, from, to);
    for (const token of [
      ...document.textTokens,
      ...findComposerCommands(document, this.commandResolver, wasChip),
    ]) {
      const end = token.index + token.fullMatch.length;
      if (!tokens.some(other => token.index < other.index + other.fullMatch.length && end > other.index)) {
        tokens.push(token);
      }
    }
    return tokens;
  }

  private decorate(state: EditorState, previous: DecorationSet): DecorationSet {
    const links = this.findTokens(state.doc, previous).filter(link => {
      const end = link.index + link.fullMatch.length;
      return !state.selection.ranges.some(range =>
        (range.from > link.index && range.from < end) || (range.to > link.index && range.to < end));
    });
    return Decoration.set(links.map(link => Decoration.replace({
      widget: 'target' in link
        ? new MentionWidget(link.title, link.target)
        : 'kind' in link
          ? new CommandWidget(link.fullMatch, link.kind)
          : new WikilinkWidget(link.fullMatch, this.app, this.component, this.linkRevision),
    }).range(link.index, link.index + link.fullMatch.length)), true);
  }

  private setSelection(anchor: number, head: number): void {
    const clamp = (position: number) => Math.max(0, Math.min(position, this.state.doc.length));
    this.apply(this.state.update({ selection: EditorSelection.single(clamp(anchor), clamp(head)) }));
  }

  private apply(transaction: Transaction): void {
    if (this.mount.phase === 'destroyed') return;
    if (this.mount.phase === 'editing') this.mount.view.dispatch(transaction);
    else {
      this.mount.state = transaction.state;
      this.element.textContent = this.state.doc.toString();
      this.syncHostDescription();
    }
  }

  private scheduleInput(): void {
    const mount = this.mount;
    if (mount.phase !== 'editing' || mount.inputPending) return;
    mount.inputPending = true;
    // Mode and completion listeners may dispatch editor changes of their own.
    queueMicrotask(() => {
      mount.inputPending = false;
      if (this.mount === mount) this.emitInput();
    });
  }

  private emitInput(): void {
    const EventConstructor = this.element.ownerDocument.defaultView!.Event;
    this.element.dispatchEvent(new EventConstructor('input', { bubbles: true }));
  }
}
