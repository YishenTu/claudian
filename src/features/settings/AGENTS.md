# Settings UI constraints

- Keep pending and in-flight text drafts owned by the settings tab across panel disposal and recreation. Reopened controls display the newest draft; a save that fails before commit retains it for retry without overwriting newer edits, and a committed save whose publication fails is never retried.
- For debounced prompt settings, compare the text inside the serialized mutation. Request a provider transition only after a real change commits and publishes successfully. Blurring an unchanged field must leave a running reply alone.
- For controls that commit immediately, reconcile their values and optimistic projections from the settings owner's committed state after the save settles. A post-commit publication failure must leave the committed value displayed.
- Bind every control that commits immediately through the tab's `CommittedControls`. A change can settle after settings reopened, and then reaches the open panel's control and what depends on it. Do not rebuild the panel for that; it would discard drafts in fields that commit on blur.
- Choose a control by how people decide, not only by the number of options:
  - On or off: the Off/On pair (`addOffOn`).
  - 2–4 fixed options with labels that fit one line: side-by-side buttons (`addCommittedChoices`) when seeing or trying the alternatives helps the choice, and always when there are only two or when a value acts on existing data as soon as it is picked. Typing or arrow keys in a closed menu commit every option they pass.
  - A menu (`addCommittedMenu`, or `addDropdown` for lists that change) for a known answer, a value set once, a longer list, and any list that depends on discovery or user content even if short today.
  - A slider for a number whose effect matters more than its exact value.
- Keep the same setting in the same control across providers.
