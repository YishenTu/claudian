import { defaultKeymap, history, historyKeymap, insertNewline } from '@codemirror/commands';
import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, StateField, type Text, Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, placeholder, WidgetType } from '@codemirror/view';
import { type App, type Component, MarkdownRenderer, setIcon } from 'obsidian';

import type { ProviderCommandKind } from '@/core/providers/commands/ProviderCommandEntry';
import { type ComposerSessionMention, findComposerSessionMentions } from '@/features/chat/composer/composerSessionMentions';
import { findComposerWikilinks } from '@/features/chat/composer/composerWikilinks';
import { t } from '@/i18n/i18n';
import { MarkdownRenderScope } from '@/shared/components/MarkdownRenderScope';
import type {
  ComposerCommandResolver,
  ComposerInputElement,
  ComposerRoleMentionResolver,
  ComposerRoleTokenMatch,
} from '@/shared/composer-dropdown/types';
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

function createChip(
  view: EditorView,
  cls: string,
  label: string,
  icon: string | null,
  text: string,
  iconClassName?: string,
): HTMLElement {
  const ownerWindow = view.dom.ownerDocument.win as Window & { createSpan: typeof createSpan };
  const el = ownerWindow.createSpan();
  el.className = `claudian-composer-chip ${cls}`;
  el.contentEditable = 'false';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', label);
  if (icon) {
    setIcon(
      el.createSpan({
        cls: iconClassName ? `claudian-composer-chip-icon ${iconClassName}` : 'claudian-composer-chip-icon',
      }),
      icon,
    );
  }
  el.append(view.dom.ownerDocument.createTextNode(text));
  return el;
}

class SessionMentionWidget extends WidgetType {
  constructor(private readonly title: string) { super(); }

  eq(other: SessionMentionWidget): boolean {
    return this.title === other.title;
  }

  toDOM(view: EditorView): HTMLElement {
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

class RoleMentionWidget extends WidgetType {
  constructor(private readonly token: ComposerRoleTokenMatch) { super(); }

  eq(other: RoleMentionWidget): boolean {
    return this.token.fullMatch === other.token.fullMatch
      && this.token.label === other.token.label
      && this.token.icon === other.token.icon
      && this.token.iconClassName === other.token.iconClassName;
  }

  toDOM(view: EditorView): HTMLElement {
    const cls = this.token.iconClassName
      ? `claudian-composer-role ${this.token.iconClassName}`
      : 'claudian-composer-role';
    return createChip(
      view,
      cls,
      `Role: ${this.token.label}`,
      this.token.icon ?? 'sparkles',
      `@${this.token.label}`,
      this.token.iconClassName,
    );
  }
}

interface ComposerCommandToken {
  index: number;
  fullMatch: string;
  kind: ProviderCommandKind;
}

interface ComposerRoleToken extends ComposerRoleTokenMatch {
  readonly isRoleToken: true;
}

type ComposerToken =
  | ComposerSessionMention
  | ReturnType<typeof findComposerWikilinks>[number]
  | ComposerCommandToken
  | ComposerRoleToken;

/** Scans that depend only on the document text, so selection-only and refresh transactions reuse them. */
interface DocumentTokens {
  /** CodeMirror documents are immutable; identity marks a text change. */
  readonly doc: Text;
  readonly text: string;
  /** Shares one Markdown parse among every token kind of this text. */
  readonly filter: MarkdownTextTokenFilter;
  /** Session mentions, then wikilinks: the resolver-independent tokens, in precedence order. */
  readonly textTokens: readonly ComposerToken[];
  readonly commandCandidates: ReadonlyArray<{ index: number; fullMatch: string }>;
}

function scanDocument(doc: Text): DocumentTokens {
  const text = doc.toString();
  const filter = createMarkdownTextTokenFilter(text);
  return {
    doc, text, filter,
    textTokens: [...findComposerSessionMentions(text, filter), ...findComposerWikilinks(text, filter)],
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

/** Owns the editable Markdown document; wikilink presentation is derived from its text. */
export class ComposerEditor {
  readonly element: ComposerInputElement;
  private state: EditorState;
  private view: EditorView | null = null;
  private readonly historyConfig = new Compartment();
  private readonly placeholderConfig = new Compartment();
  private placeholderText = t('chat.composer.placeholder');
  private ghostText: string | null = null;
  private destroyed = false;
  /** The host until the editor mounts, then CodeMirror's content element, which outlives editor teardown. */
  private textbox: HTMLElement;
  private inputPending = false;
  private linkRevision = 0;
  private commandResolver: ComposerCommandResolver | null = null;
  private roleMentionResolver: ComposerRoleMentionResolver | null = null;
  private documentTokens: DocumentTokens | null = null;
  private readonly removeFileLinkHandler: () => void;
  private readonly removeWindowMigrationHandler: () => void;

  constructor(parent: HTMLElement, private readonly app: App, private readonly component: Component) {
    const host = parent.createDiv({
      cls: 'claudian-input claudian-composer-editor',
      attr: { role: 'textbox', 'aria-label': t('chat.composer.message'), 'aria-multiline': 'true', tabindex: '0', dir: 'auto' },
    });
    this.element = host as unknown as ComposerInputElement;
    this.textbox = host;
    this.removeFileLinkHandler = registerFileLinkHandler(app, host);
    const decorations = StateField.define<DecorationSet>({
      create: state => this.decorate(state, Decoration.none),
      update: (value, transaction) => this.decorate(transaction.state, value.map(transaction.changes)),
      provide: field => EditorView.decorations.from(field),
    });
    this.state = EditorState.create({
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
        EditorView.contentAttributes.of({
          'aria-label': t('chat.composer.message'), 'aria-multiline': 'true', role: 'textbox', spellcheck: 'true', autocorrect: 'on',
        }),
        EditorView.contentAttributes.of(view => {
          const description = this.ghostDescription(view.state.doc.length);
          return description ? { 'aria-description': description } : null;
        }),
        EditorView.domEventHandlers({ input: event => { event.stopPropagation(); return false; } }),
        EditorView.updateListener.of(update => {
          this.state = update.state;
          if (update.docChanged && !update.transactions.every(transaction => transaction.annotation(programmatic))) {
            this.scheduleInput();
          }
        }),
      ],
    });
    Object.defineProperties(host, {
      value: {
        get: () => this.state.doc.toString(),
        set: (value: string) => {
          // A replacement starts a new draft with its own undo history.
          this.apply(this.state.update({
            changes: { from: 0, to: this.state.doc.length, insert: value },
            selection: { anchor: value.length },
            effects: this.historyConfig.reconfigure([]),
            annotations: [programmatic.of(true), Transaction.addToHistory.of(false)],
          }));
          this.apply(this.state.update({ effects: this.historyConfig.reconfigure(history()) }));
        },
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
    this.element.replaceText = (from, to, text) => {
      const change = this.state.changes({ from, to, insert: text });
      this.apply(this.state.update({
        changes: change,
        selection: { anchor: from + text.length },
        annotations: programmatic.of(true),
        userEvent: 'input.complete',
      }));
    };
    this.element.setCommandResolver = resolver => {
      this.commandResolver = resolver;
      this.refreshLinks();
    };
    this.element.setRoleMentionResolver = resolver => {
      this.roleMentionResolver = resolver;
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

  refreshLinks(): void {
    if (this.destroyed) return;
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
    const content = createSpan();
    content.createSpan({ text });
    content.append(' ');
    content.createSpan({ cls: 'claudian-prompt-suggestion-hint', text: `(${t('chat.promptSuggestionHint')})` });
    return content;
  }

  destroy(): void {
    this.destroyed = true;
    this.element.removeEventListener('focusin', this.onFocusIn);
    this.removeWindowMigrationHandler();
    this.removeFileLinkHandler();
    this.view?.destroy();
    this.view = null;
  }

  // Chromium skips the `focus` event's `focusin` when the handler moves focus,
  // which would hide this handoff from ancestors that track focus transitions.
  private readonly onFocusIn = (event: FocusEvent): void => {
    if (this.destroyed) return;
    if (event.target !== this.element) return;
    if (!this.view) {
      this.element.replaceChildren();
      this.element.removeAttribute('role');
      this.element.removeAttribute('aria-multiline');
      this.element.setAttribute('tabindex', '-1');
      this.view = new EditorView({ state: this.state, parent: this.element });
      this.syncHostDescription();
      // Popups opened before mount keep their relationships on the new textbox.
      for (const attribute of INPUT_RELATIONSHIP_ATTRIBUTES) {
        const value = this.element.getAttribute(attribute);
        this.element.removeAttribute(attribute);
        if (value !== null) this.view.contentDOM.setAttribute(attribute, value);
      }
      this.textbox = this.view.contentDOM;
    }
    this.view.focus();
  };

  private findRoleMentions(
    document: DocumentTokens,
    wasChip: (from: number, to: number) => boolean,
  ): ComposerRoleToken[] {
    if (!this.roleMentionResolver) return [];
    const raw = this.roleMentionResolver(document.text, wasChip).map(token => ({
      ...token,
      isRoleToken: true as const,
    }));
    return document.filter(raw);
  }

  private findTokens(doc: Text, previous: DecorationSet): ComposerToken[] {
    if (this.documentTokens?.doc !== doc) this.documentTokens = scanDocument(doc);
    const document = this.documentTokens;
    const tokens: ComposerToken[] = [];
    const wasChip = (from: number, to: number) => isChipRange(previous, from, to);
    for (const token of [
      ...document.textTokens,
      ...findComposerCommands(document, this.commandResolver, wasChip),
      ...this.findRoleMentions(document, wasChip),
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
      widget: 'conversationId' in link
        ? new SessionMentionWidget(link.title)
        : 'isRoleToken' in link
          ? new RoleMentionWidget(link)
          : 'kind' in link
            ? new CommandWidget(link.fullMatch, link.kind)
            : new WikilinkWidget(link.fullMatch, this.app, this.component, this.linkRevision),
    }).range(link.index, link.index + link.fullMatch.length)), true);
  }

  private setSelection(from: number, to: number): void {
    const clamp = (position: number) => Math.max(0, Math.min(position, this.state.doc.length));
    this.apply(this.state.update({ selection: EditorSelection.single(clamp(from), clamp(to)) }));
  }

  private apply(transaction: Transaction): void {
    if (this.destroyed) return;
    if (this.view) this.view.dispatch(transaction);
    else {
      this.state = transaction.state;
      this.element.textContent = this.state.doc.toString();
      this.syncHostDescription();
    }
  }

  private scheduleInput(): void {
    if (this.inputPending) return;
    this.inputPending = true;
    // Mode and completion listeners may dispatch editor changes of their own.
    queueMicrotask(() => {
      this.inputPending = false;
      if (!this.destroyed) this.emitInput();
    });
  }

  private emitInput(): void {
    const EventConstructor = this.element.ownerDocument.defaultView!.Event;
    this.element.dispatchEvent(new EventConstructor('input', { bubbles: true }));
  }
}
