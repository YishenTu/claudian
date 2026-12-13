# Agent skill constraints

- Vault skill management is filesystem-only and never changes how providers discover skills. Read the `.claude/skills` → `.agents/skills` link state from disk on each device. Persist only the Vault-wide fact that Sync ran (`skillsSynced`). When removing a folder link, unlink it without trashing or following its target.
- Recheck the planned link state before Sync. Convert commands even when the Claude skills folder is missing. Link only after all planned work succeeds. Recheck that a duplicate still matches its shared copy before discarding it without confirmation.
