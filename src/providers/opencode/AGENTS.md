# OpenCode constraints

## Verification

- Verify changes to the undocumented plugin tool bridge against a real installed `opencode serve` with an isolated database and fake LLM; mocks cannot establish native registration or caller identity.

## Native storage and discovery

- Preserve the conversation's trusted database path across session updates until a typed history/environment transition replaces it. Recovery locators cannot become live bindings.
- Only OpenCode v2 runs; any other installed major is rejected. Claudian records carry no native version, and only `opencode serve` decides whether a session exists, never OpenCode's storage directly.
- A recorded database never silently moves. History, model recovery, forks and execution resolve it through one policy (`OpencodeBindingDatabase`) that may refuse access (missing file, or neither in a trusted data root nor the configured `OPENCODE_DB`) but never rewrites the locator; only a binding without one, or with no session left to locate, starts on the current database.
- Execution refuses to resume or fork on a refused database before launching any server: a resume reports the session missing and keeps the binding with its recorded database, and a deferred fork fails with its source kept.
- A fork is created natively at its first send (safe while the source runs a turn: the bounded copy ends before the forked reply's idle entry); until then its `forkSource` is its state, and it shows the source through the forked reply. Its first prompt gets a native `synthetic` fork-notice row, model context that the transcript never shows. Native fork renumbers copied messages, so until the fork reloads, its transcript keeps ancestors' ids for inherited replies; the fork seam resolves them through native fork lineage to the row at the same position, which must keep the ancestor row's creation time (native fork copies it; a row added or replaced natively is refused).
- A missing or refused session keeps its locator (live binding or previous session) so it reads again once accessible or migrated; retired sessions are read only from their recorded database.
- Model/command probes may query native catalog endpoints with the native database to retain saved credentials, but must never create a session. Discovery must not create a real chat session for history-backed conversations lacking a native binding.
- Environment/CLI fingerprint changes fence discovery publication; keep model catalog rows until explicit refresh. They keep every binding and let old native work and cleanup drain before retiring its server; a binding without a recorded database resumes against the current one. Previous sessions written by earlier versions stay recovery-only.
- OpenCode keeps saved credentials in its native database, so executions that request in-memory storage run against the native database and delete their native session on disposal.

- Revert staging can write workspace files immediately, including when replacing an existing stage. Preview must be read-only and a pending native revert belongs to its caller. Check native assistant snapshots before a combined rewind: OpenCode can acknowledge a file revert in a non-Git directory while leaving its edits on disk.

## Runtime, turns, and tools

- Managed launch artifacts may layer over user configuration, never replace it.
- Consumers may share a process for a compatible environment and persistent database, including auxiliary sessions. Sessions still own cancellation and interactions independently; in-memory execution and different database bindings require separate processes. Dynamic system instructions must use distinct agent definitions, never mutate an agent used by another session.
- Steers enter the native session inbox and are accepted only on inbox delivery, after the submitted prompt's own user boundary; the requested run stays open until each admitted steer is delivered or recalled. Interrupts leave undelivered inbox items queued, so any path that ends the run must recall them.
- OpenCode keeps an admitted prompt even when Stop interrupts it before its turn starts; the cancelled run still announces that prompt's user boundary with its admitted id.
- Session tools use a module plugin folder in private managed storage; the native tool API requires `codemode: false` for direct tools. Keep the per-process call route outside the server-sharing key. Resolve native callers through kernel ownership, including children; a child must never inherit a later run's tool policy or cancellation lifetime. Auxiliary agents retain their deny-all policy.
- The background-task list reads OpenCode's experimental job list (`descendants=true`, so a child's own shells are included). Job rows outlive the server that ran them, still `running`, so rows that started before the current server process are dropped. A child session's rows keep that session as their parent, also once its own subagent job has ended.
