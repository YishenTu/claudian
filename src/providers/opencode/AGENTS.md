# OpenCode constraints

## Verification

- Verify changes to how session tools attach against a real installed `opencode serve` with an isolated database and fake LLM; mocks cannot establish native registration or caller identity. `OpencodeSessionTools.native.test.ts` does this.

## Native storage and discovery

- Only OpenCode v2 runs; any other installed major is rejected. Claudian records carry no native version, and only `opencode serve` decides whether a session exists, never OpenCode's storage directly.
- Separate recorded database identity from permission to open it. Use `OpencodeBindingDatabase` for history, model recovery, forks and execution. A missing file or a path outside trusted data roots and the configured `OPENCODE_DB` can block access without changing the locator. Use the current database only when no database was recorded or no session remains to locate.
- Refuse an inaccessible recorded database before server launch. Report a resume as missing and keep the binding. Fail a deferred fork with its source intact. Preserve locators for missing or refused sessions so reads can recover when access returns. Read `previousSessions` only from their recorded databases. Never resume or fork them.
- Probe native model and command catalogs without creating a session. Server readiness can precede model discovery. Bound the wait for an empty catalog separately and start the grace period for a missing selection only once models appear. Configure the turn with the validated model id.
- Once a default launch commits, only it may publish provider-wide metadata. Fence discovery results across environment and CLI changes. Keep model rows until explicit refresh. Let work and cleanup on superseded launches drain before retiring their servers.
- Catalog probes may use the native database for saved credentials. Run disposable sessions against the native database for the same reason. On disposal, wait for late creation responses and delete the resulting sessions, even across kernel replacement. A configured `:memory:` database requires its own process.

## Forks and rewind

- Defer native fork creation to the first send. Until then `forkSource` shows the source through the checkpoint. Even while the source runs a turn, bound the copy before the forked reply's idle entry. Keep the first prompt's synthetic fork notice in native context only.
- Native forks renumber copied messages. Until reload, inherited replies can have ancestor ids. Resolve through fork lineage by position and verify the copied creation time. Refuse inserted or replaced rows.
- Revert staging can write workspace files immediately, including when replacing an existing stage. Preview must be read-only and a pending native revert belongs to its caller. Check native assistant snapshots before a combined rewind because OpenCode can acknowledge a file revert in a non-Git directory while leaving its edits on disk.

## Runtime, turns, and tools

- Managed launch artifacts may layer over user configuration, never replace it.
- Consumers, including auxiliary sessions, may share a process for a compatible environment and persistent database. Different database bindings require separate processes. Give dynamic system instructions distinct agent definitions so changes cannot affect another session.
- Steers enter the native session inbox and are accepted only on inbox delivery, after the submitted prompt's own user boundary; the requested run stays open until each admitted steer is delivered or recalled. Interrupts leave undelivered inbox items queued, so any path that ends the run must recall them.
- OpenCode keeps an admitted prompt even when Stop interrupts it before its turn starts; the cancelled run still announces that prompt's user boundary with its admitted id.
- Each process gets one session-tool MCP server through its inline launch config, with `codemode: false` so the model sees the tools directly. Its calls name the calling session in `_meta["ai.opencode/sessionID"]`; reject a call without it. OpenCode omits a server that starts slowly, so main sessions wait for it before their first prompt. Keep the per-process route outside the server-sharing key. Resolve native callers through kernel ownership, including children; a child must never inherit a later run's tool policy or cancellation lifetime. Auxiliary agents retain their deny-all policy.
- The background-task list reads OpenCode's experimental job list (`descendants=true`, so a child's own shells are included). Job rows outlive the server that ran them, still `running`, so rows that started before the current server process are dropped. A child session's rows keep that session as their parent, also once its own subagent job has ended.
