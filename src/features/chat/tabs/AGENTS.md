# Tab constraints

- An enabled provider declaring `startsSharedRuntimeOnTabPresence` may start its shared runtime for a committed tab, including an inactive restored tab or blank draft. Recheck committed presence after workspace initialization. This exception never allows creating a session, thread, turn or native history.
- Optimistic tab presentation must not enter persistence before admission/switch commit. Failed assembly/activation restores the prior committed owner; post-commit observer failure cannot undo membership.
- Close claims presentation membership reversibly until successor publication succeeds; it never pauses session admission. Rebind preserves tab order and label, leaves the old session's drafts with that session, and releases the old attachment only after the replacement commits. In compact, a main draft moves with the tab only when its session can no longer be shown: a never-sent blank draft or a deleted conversation. A failed rebind puts it back. Duplicate close/destroy must not repeat effects.
- Only `TabRuntimeFactory` assembles the runtime and registers resource ownership. Keep `tabs/runtime/` private to the factory and its internals. Those internals cannot import the factory.
- Before publishing a fork destination, revalidate the original tab request as well as the session source.
