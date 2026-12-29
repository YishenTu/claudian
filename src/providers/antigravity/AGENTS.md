# Antigravity constraints

## Creation and resume

- Target current agy. Authentication is native. Never call ACP `authenticate` or store Google credentials. Point authentication failures to `agy acp --login`.
- agy's ACP server lacks ephemeral sessions, session delete and fast mode. On disposal, once agy's process has stopped, run `agy conversations clean --yes <id>` for each session created with `disabled-if-supported` or an ephemeral lifecycle under `provider-default`, including side-chat forks. Use the launch context that created it. Never pass a resumed session or a fork's source. The command keeps transcripts and refuses every id if one is unknown.
- Never fall back from `session/resume` to `session/load`. Earlier agy builds could acknowledge a nonexistent id and fail only at the next prompt. Older `historySessionId` locators remain readable because transcripts can outlive the session database.
- Resolve the store from HOME, USERPROFILE on Windows or the distro's Linux HOME read inside WSL. Under WSL map only agy's top-level `Path`, `AbsolutePath` and `Cwd` arguments, ACP locations and diff paths to host paths, live and in history. Leave nested MCP arguments literal.
- Keep the default agent for main chat so its persona, rules, tools and subagents survive. Send the current prompt only as `_meta.antigravity.systemPrompt.append` on every resume. An append on `session/new` persists and stacks with later appends. Resume immediately after creation and again before the next turn when instructions change.
- Auxiliary sessions need custom agents because the default ignores `disableBuiltInTools`. Only prepare and select an agent for `session/new`. Its body and restricted tools are frozen at creation. Resume without file checks, agent selection or prompt append. Exclude subagent tools and all MCP servers since even an empty native tool list permits MCP.
- Only marked generated `agent.md` files belong to Claudian. Leave their directories alone. Refuse foreign or malformed files and fail creation on preparation errors. Never fall back to the default agent.
- Publish the created id before any required resume so a failed or cancelled setup can retry it. A fresh custom agent needs a resume only for ACP MCP setup. Under WSL use the Windows interop stdio relay for session tools because default NAT cannot reach the host loopback.

## Forks and rewind

- Use `step-<index>` in `session/fork`'s `_meta.jetbrains.air.fork.messageId`. agy keeps the turn containing that step up to the next `USER_INPUT` (prompt or steer), including intervening automatic replies. Without a later `USER_INPUT`, the fork keeps everything recorded so far. Inherited steps are valid too. Capture the latest live chunk step or the reply's first transcript step. Consume chunk `messageId` before ACP normalization so each model call does not split the reply.
- Fork only in a process that never loaded the source. A previously loaded copy can be stale, whereas a fresh process can fork stored steps even during a source turn. Defer native creation until the child's first send, then fork and resume in its own process. Until then resolve `forkSource` within the inherited history.
- A fork's transcript contains only its own steps with continuing indexes. Capture `inheritedHistory` from the lineage at fork selection. Refresh the cut immediately before native creation if the fork ended at the source's latest turn. Replay each ancestor up to but excluding `endStep` before the child's own steps. Legacy `forkSessionId` names an already-created fork. Resume it and drop the marker on the first prompt.
- agy has no rewind. Name a prompt by the preceding step (`after:step-<index>`) or `after:start` for the first prompt. In a fresh process, after a steer or after a sent run ends without a step, consult the stored transcript. Prefer a newer live step. Leave the id unknown if neither establishes a cut.
- Rewind only the conversation, while neither a run nor an automatic reply is active. Start fresh for the first prompt. For an unmaterialized child, move its fork source and inherited cut. Otherwise fork immediately in a short-lived process, then close the abandoned session before shutting down the process that held it so its background commands stop. Leave the old session in agy's list.

## Models and discovery

- Session config options are authoritative. Apply changed model, `thought_level` and mode via `session/set_config_option`. Retire the process if cancellation interrupts configuration, since cached values may be stale. Only the current model reports `thought_level`. Send none for fixed-effort models. When switching models, an exact id advertised in `models.availableModels` can apply an explicit effort together with the model.
- Prefer live reports over standalone `agy models` discovery, even when an earlier probe finishes later. Its variant list omits the current model and a lone effort suffix can belong to a fixed model id.
- Slash command discovery requires an ACP session. Run it only where native creation is explicitly permitted. Hide unsupported built-ins by name because agy provides no built-in marker.

## Permissions and tools

- agy relays subagent and workflow approvals and `ask_question` forms on the parent session with prefixed call ids. Only subagent calls needing input reach ACP. Saved permissions apply first. agy fails a subagent call whose approval goes unanswered for 60 seconds without cancelling the request, so dismiss an open approval once its call ends. YOLO runs native `default` and approves relayed requests, leaving native denials intact. Never pass `--dangerously-skip-permissions`, which is process-wide, or select native `plan`.
- Auxiliary passive policy denies all requests. Read-only denies all except `run_command`, which Inline Edit auto-approves. agy lacks a read-only shell, asks even for `ls` and can allow writes unasked in native Auto.
- Advertise elicitation for `ask_question`. Match option `const` values before labels and put free text in `<field>_other`. Retain answers by tool call id because the completed update omits them.
- Live ACP completions for `search_web`, `manage_task` and `run_workflow` can omit tool output. Recover it from the current prompt's completed SQLite rows only when both the native call id and tool name match.
- `session/prompt` waits for subagents, background commands, workflows and one-shot schedules. A steer inherits the wait. Reports reach only the transcript, but the replies stream before settlement. agy echoes no prompt or steer. Emit user boundaries explicitly, including a prompt agy answers cancelled before output. Confirm a steer when its predecessor settles or the turn completes.

## Between turns and shutdown

- A daemon's exit or wakeup can trigger an unmarked live reply after `end_turn`. Main chat treats it as a background turn. Hold the next prompt until it closes so a fast answer cannot join it. Use the last prompt that reached agy for approvals, questions and session tools even while a newer prompt waits. Fail closed. Auxiliary sessions get no background turn and keep denying requests.
- Each model call ends with `usage_update` and can be followed by tools. Settle after a quiet interval following usage or once a denied call fails, including when the rest of its parallel batch ends after it. Without final usage, allow the longer silence timeout only once all tools and client requests have settled.
- `session/cancel` also stops background tasks and subagents. Late updates for their calls may arrive after cancellation settles. Until agy starts a new call, drop updates unknown to the new run. Outside that window, an unseen call can be an earlier daemon and should be shown.
- Process exit alone orphans daemon commands. Before shutdown attempt a bounded `session/close` on the loaded session. Block idle release from daemon launch until completion or failure. A subagent started by an automatic reply has no open prompt or ACP lifecycle to track. Idle release can end it, and a later report counts as an external history change.

## History and usage

- Prefer transcript JSONL for history because ACP replay drops results. SQLite is optional and read-only. Match stored steps to each transcript's own session and range because a fork database includes inherited steps. Keep the original launch in inherited history because agy can rewrite command and workflow rows after the fork.
- Both prompt response usage and transcript planner counts include reasoning in output. Omit restored rates when any model call's count is missing or timing cannot be tied to that prompt.
- Use only `usage_update`'s `used` and `size` for context. Neither size nor native model metadata establishes a compaction threshold. Hide the meter without a usable report. A summarizing call measures the old context. A later call can measure the new context within the same `/compact` prompt.
- ACP has no compaction event. Emit one boundary for successful `/compact` unless a steer took over. A completed checkpoint before a streamed reply already supplies that boundary. Automatic compaction needs a completed checkpoint between known steps. Replay completed `CHECKPOINT`s. Task-sender `SYSTEM_MESSAGE`s are notifications. System-sender notices supply context only.
- agy can return `end_turn` with usage after a failure. Treat that response as a failure only when the final SQLite row is a completed error with the warning's step id. Earlier errors can recover.
- JSONL keeps discarded drafts. Omit text and thinking from `ERROR` planner steps, preserve their tool calls and never use them to establish completion.
- A stopped model or tool step marked `CANCELED` means interruption even mid-transcript. Exclude a denied batch because it runs in parallel, so canceled and finished siblings can be recorded on either side of the denial. A successful final planner reply without tools, completed checkpoint or terminal permission denial completes a reply. Denial also completes live.
- Otherwise mark unfinished output interrupted without completion timing only at transcript end. That snapshot may still be running elsewhere. A user input could be a steer and a task report can split a run. Neither, nor an empty or system-only segment or a background launch marked `RUNNING`, proves a stop.
