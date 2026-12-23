# Tab constraints

- An enabled provider declaring `startsSharedRuntimeOnTabPresence` may start its shared runtime for a committed tab, including an inactive restored tab or blank draft. Recheck committed presence after workspace initialization. This exception never allows creating a session, thread, turn or native history.
- Optimistic tab presentation must not enter persistence before admission/switch commit. Failed assembly/activation restores the prior committed owner; post-commit observer failure cannot undo membership.
- Close claims presentation membership reversibly until successor publication succeeds; it never pauses session admission. Rebind preserves tab order, label and the main draft, and parks the side draft with its session (a wide preview instead parks all the old session's text in `ParkedDrafts`), and releases the old attachment only after the replacement commits. Duplicate close/destroy must not repeat effects.
- Only `TabRuntimeFactory` assembles the runtime and registers resource ownership. Keep `tabs/runtime/` private to the factory and its internals. Those internals cannot import the factory.
- Before publishing a fork destination, revalidate the original tab request as well as the session source.
