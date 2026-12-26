import type { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

export interface RecipientPickerOptions {
  readonly el: HTMLElement;
  readonly labelEl: HTMLElement;
  readonly menus: ToolbarMenuGroup;
  /** Null starts a new session. */
  readonly recipientId: string | null;
  onChange(): void;
}

/** Chooses who a prompt goes to; the session manager supplies it, since it owns the session list. */
export interface RecipientPicker {
  readonly value: string | null;
  dispose(): void;
}

export type CreateRecipientPicker = (options: RecipientPickerOptions) => RecipientPicker;
