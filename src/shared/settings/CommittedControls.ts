import type { CommittedControl, SettingsControls } from '@/core/providers/types';

/**
 * Keeps native controls aligned with the serialized settings owner's committed snapshot. The settings tab keeps one
 * for every panel it opens: a change can settle after its panel was rebuilt, and then reaches the open one's controls.
 */
export class CommittedControls implements SettingsControls {
  /** Shows what was committed elsewhere, in each control of the open panel. */
  readonly #catchUp = new Set<() => void>();

  bind<T>(
    control: { setValue(value: T): unknown; onChange(callback: (value: T) => Promise<void>): unknown },
    getValue: () => T,
    save: (value: T) => Promise<void | false>,
    onChanged?: () => void,
  ): CommittedControl {
    type Display = { phase: 'ready' | 'saving'; value: T } | { phase: 'synchronizing' };
    let display: Display = { phase: 'ready', value: getValue() };
    control.setValue(display.value);
    const show = (committed: T): void => {
      display = { phase: 'synchronizing' };
      try {
        control.setValue(committed);
      } finally {
        display = { phase: 'ready', value: committed };
      }
    };
    control.onChange(async value => {
      if (display.phase === 'synchronizing') return;
      const edit: Display = { phase: 'saving', value: display.value };
      display = edit;
      try {
        if (await save(value) === false && display === edit) {
          display = { phase: 'ready', value: edit.value };
        }
      } finally {
        // Only the newest edit reconciles the control, including a save that failed after commit.
        if (display === edit) {
          const committed = getValue();
          show(committed);
          if (committed !== edit.value) onChanged?.();
        }
        for (const catchUp of [...this.#catchUp]) catchUp();
      }
    });
    this.#catchUp.add(() => {
      const committed = getValue();
      if (display.phase !== 'ready' || display.value === committed) return;
      show(committed);
      onChanged?.();
    });
    return {
      refresh() {
        if (display.phase === 'ready') show(getValue());
      },
    };
  }

  /** Lets go of the controls of a panel that closed. Their changes still settle. */
  release(): void {
    this.#catchUp.clear();
  }
}
