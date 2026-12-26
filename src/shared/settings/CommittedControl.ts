export interface CommittedControl {
  /** Shows the committed value again after something else changed it. An edit in progress settles by itself. */
  refresh(): void;
}

/**
 * Keep a native control aligned with the serialized settings owner's committed snapshot.
 * `save` returns false when the draft must stay visible, such as a validation failure.
 */
export function bindCommittedControl<T>(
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
    }
  });
  return {
    refresh() {
      if (display.phase === 'ready') show(getValue());
    },
  };
}
