/**
 * Keep a native control aligned with the serialized settings owner's committed snapshot.
 * `save` returns false when the draft must stay visible, such as a validation failure.
 */
export function bindCommittedControl<T>(
  control: { setValue(value: T): unknown; onChange(callback: (value: T) => Promise<void>): unknown },
  getValue: () => T,
  save: (value: T) => Promise<void | false>,
  onChanged?: () => void,
): void {
  let synchronizing = false;
  let generation = 0;
  let displayed = getValue();
  control.setValue(displayed);
  control.onChange(async value => {
    if (synchronizing) return;
    const savedGeneration = ++generation;
    const previous = displayed;
    let resync = true;
    try {
      if (await save(value) === false) resync = false;
    } finally {
      // A newer edit owns the draft. An older save must not write the committed value over it.
      if (resync && savedGeneration === generation) {
        synchronizing = true;
        try {
          displayed = getValue();
          control.setValue(displayed);
        } finally {
          synchronizing = false;
        }
        if (displayed !== previous) onChanged?.();
      }
    }
  });
}
