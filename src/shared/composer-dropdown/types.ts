import type { ProviderCommandKind } from '@/core/providers/commands/ProviderCommandEntry';

/** Text/caret contract shared by native inputs and the Main Chat rich editor. */
export interface ComposerInputElement extends HTMLElement {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  placeholder: string;
  replaceText?: (from: number, to: number, text: string) => void;
  /** Whether an IME composition owns the input, from `compositionstart` until `compositionend`. */
  isComposing?: () => boolean;
  /** Transient placeholder presentation, never part of value or undo history. */
  setGhostText?: (text: string | null) => void;
  /** Lets an input present completed command and skill tokens; setting it again re-resolves them. */
  setCommandResolver?: (resolver: ComposerCommandResolver | null) => void;
  /** Lets an input present completed `@Role` mention tokens as inline chips; setting it again re-resolves them. */
  setRoleMentionResolver?: (resolver: ComposerRoleMentionResolver | null) => void;
  /** Completed chips are not editable completion queries. */
  isChipRange?: (from: number, to: number) => boolean;
  /**
   * Whether the collapsed caret is on the first (`up`) or last (`down`) rendered row, counting soft
   * wraps. Null when the input cannot measure its layout.
   */
  isCaretOnEdgeRow?: (direction: 'up' | 'down') => boolean | null;
  /** Element currently exposed as the textbox; popup relationships belong on it. Defaults to the input itself. */
  getAccessibleTextbox?: () => HTMLElement;
}

export type ComposerCommandResolver = (token: string, atInputStart: boolean) => ProviderCommandKind | null;

export interface ComposerRoleTokenMatch {
  readonly index: number;
  readonly fullMatch: string;
  readonly label: string;
  readonly icon?: string;
  readonly iconClassName?: string;
}

export type ComposerRoleMentionResolver = (
  text: string,
  wasChip: (from: number, to: number) => boolean,
) => readonly ComposerRoleTokenMatch[];

export interface ComposerTriggerMatch {
  readonly atInputStart: boolean;
  readonly end: number;
  readonly query: string;
  readonly start: number;
  readonly trigger: string;
}

/** Half-open character range of the typed query within a displayed text. */
export interface ComposerTextMatch {
  readonly start: number;
  readonly end: number;
}

export interface ComposerDropdownValueItem {
  readonly className?: string;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly group?: string;
  readonly icon?: string;
  readonly id: string;
  readonly kind: 'value';
  readonly label: string;
  readonly labelMatch?: ComposerTextMatch;
  /** Secondary name shown in parentheses after the label, such as the alias the query matched. */
  readonly labelNote?: { readonly text: string; readonly match?: ComposerTextMatch };
  readonly replacement: string;
  readonly value?: unknown;
}

export interface ComposerDropdownStatusItem {
  readonly className?: string;
  readonly detail?: string;
  readonly id: string;
  readonly kind: 'status';
  readonly label: string;
  readonly state: 'empty' | 'error' | 'loading';
}

export type ComposerDropdownItem =
  | ComposerDropdownValueItem
  | ComposerDropdownStatusItem;

export type ComposerSelectionAction =
  | { readonly kind: 'none' }
  | {
    readonly kind: 'invoke';
    readonly onApplied: () => void;
  }
  | {
    readonly kind: 'replace';
    readonly text: string;
  };

export interface ComposerDropdownSource {
  readonly id: string;
  onOpen?(): void;
  onClose?(): void;
  load(
    match: ComposerTriggerMatch,
    signal: AbortSignal,
  ): Promise<readonly ComposerDropdownItem[]> | readonly ComposerDropdownItem[];
  match(input: string, cursor: number): ComposerTriggerMatch | null;
  select(
    item: ComposerDropdownValueItem,
    match: ComposerTriggerMatch,
  ): ComposerSelectionAction;
  subscribeInvalidation?(listener: () => void): () => void;
}
