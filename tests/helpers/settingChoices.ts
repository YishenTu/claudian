import { type BoundFunctions, fireEvent, type queries, within } from '@testing-library/dom';

import { controlChangeSettled } from './ObsidianHost';

/** A setting whose few values stand side by side as buttons. */
export function settingChoice(ui: BoundFunctions<typeof queries>, name: string) {
  const group = ui.getByRole('group', { name });
  return {
    group,
    get value(): string {
      return within(group).getAllByRole('button', { pressed: true }).map(button => button.textContent).join();
    },
    /** Settles with the change it starts. */
    choose(label: string): Promise<void> {
      const button = within(group).getByRole('button', { name: label });
      fireEvent.click(button);
      return controlChangeSettled(button);
    },
  };
}

export const INSTALLATION_METHODS = { 'native-windows': 'Native Windows', wsl: 'WSL' } as const;
