# Claude constraints

- Preserve a live SDK query across turns when native setters suffice. Prompt/tool/plugin/settings-source/launch changes require restart without losing intended binding.
- Native incremental and final assistant messages can duplicate text. Deduplicate them while merging assistant input usage with result `modelUsage.contextWindow`; multi-model context selection must return unknown on ambiguity. `getContextUsage().rawMaxTokens` describes the autocompact threshold and must not supply the context-meter denominator.
- Metadata discovery uses the configured runtime without inference or persisted sessions. Read command metadata after session init: MCP commands can arrive after the initialize response.
- Resolve Node-backed launches through the full Node executable path when available. Handle abort manually: Obsidian's cross-realm `AbortSignal` cannot safely be passed to Node spawn.
- Native Claude owns plugin installation and enablement. Plugin discovery is read-only; permission approvals use SDK permission updates rather than rewriting native settings.
- Native Claude owns user MCP setup/authentication/health. Claudian may add its own in-process session-tool server per query, without `strictMcpConfig` or user-config changes. Keep the MCP SDK and zod out of the runtime bundle. Never read, inject, migrate, or delete the obsolete `.claude/mcp.json`.
- Resolve native history through configured Claude home, not hardcoded default paths.
- History replay ports Claude Code's own rebuild (the SDK's `getSessionMessages`, cut at a resume point as `resumeSessionAt` does); deviations are listed on `filterActiveBranch` and are display-only. Check a change against the SDK over real transcripts, not file order or hand-built layouts alone.
- Missing authoritative checkpoint/latest-segment model evidence cannot fall back to an older segment or make a recovery-only locator resumable.
- A returned session differing from the resume target triggers history recovery, except initial fork session initialization. Late automatic turns may arrive without a handler.
- A steer belongs to the requested run until a result consumes it, whether Claude folds it mid-turn or runs it as the next native turn. `queued_turn_count` reads 0 while a steer waits for the next native turn; when Claude reports session state, only `idle` ends a run with unconsumed steers. Queued sends survive a native interrupt, so cancelling with an undelivered steer must replace the process.
- A rewind resumes at the entry before the prompt in the session file, never at chat's previous reply id: a stopped turn's partial reply and interrupt record reach the file after Stop ends the run, so chat never holds their ids.
