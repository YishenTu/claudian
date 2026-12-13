# DeepSeek Harness constraints

## Verification

- Claudian has no native version gate. Whenever the tested dsh version changes, verify against real dsh that ephemeral roots, side-chat forks and their subagents leave nothing under `DSH_HOME` or the spill root and stay out of a concurrent dsh web's workspaces. Include oversized output, input and tool images, inherited images and successful Files API uploads.
- Check the native persistence extension point, `session/event` routing, header lineage, Agent initiator context, spill and attachment APIs, projection cache and workspace membership. Capture the source in the `session/fork` call scope because dsh 0.2.2 omits it from fork headers.

## Launch and configuration

- Preserve the user's selected Web or Desktop profile, credentials, model defaults and MCP configuration. Presets are invocation overlays. Never provision a Claudian profile or reconstruct native configuration. Harness owns tool execution, permissions and persistence.
- Desktop-only installations must work without npm dsh, system Node or a Web profile. Desktop's bundled `dsh` command and Windows npm shims locate installations. Never spawn them. Run Desktop's executable as Node on its bundled Host CLI, and npm dsh through Node on its package entry. WSL requires Linux Node, the Linux npm package and a user-configured Web profile in that distro.
- Keep native version differences in the compatibility plugin, including tool presentation and `list_agents`. Limit the other bundled plugins to lifetime, ephemeral storage and session tools. Closing Claudian's stdin must end the Host so native writers drain.
- Apply prompt and code-mode changes through files on the next native turn without a restart. Sessions sharing a preset may have different prompts. Only the claimant writes its session's literal prompt and releasing the claim removes it. CLI, environment and additional preset plugin changes require provider transitions.
- Keep both chat preset ids (including legacy `claudian-code`) identical. Code mode is a live per-agent choice. Append user plugins only to chat presets, after Claudian's own entries. Auxiliary agents use direct tools and fixed native restrictions for their entire lifetime.
- Verify permission changes against native preset, sandbox and approval state together. A label or successful command receipt alone cannot establish the active policy.

## Host ownership and recovery

- Only the workspace-owned `DeepSeekHost` starts, reconnects or stops the process shared by sessions and history reads. Sessions attach through leases. Only `DeepSeekRoster` subscribes to global streams. Route interactions to the nearest claimed subagent ancestor. Forks are independent roots even when native names their source as parent. Allow at most one claimant per native session per Host.
- Stop owned work on user Stop or conversation close. On other session failures, retain the Host lease, observer and claim so work stays visible and stoppable until the next send releases and rebinds. Release them if the observer itself has failed. Never restart a shared Host to stop one session's unconfirmed work.
- On Host loss, fail attached sessions recoverably and release their Host leases and claims without issuing Stop. Process retirement already ends all native work.
- Only the Host recovers heartbeat drops. Reconnect a live process within a bounded budget on each drop and close superseded sockets. Pause observer waits and Stop deadlines only from reconnect reset through the new roster baseline. Process retirement ends the waits.
- Native has no close-session RPC. Touched sessions retain writers and ephemeral sessions retain memory until process exit. Never remove native locks to work around `session/writer-held`.

## History and resume

- Preserve the saved store and preset across resume and fork. Web and Desktop share `DSH_HOME`. Use the child environment's home rules (`USERPROFILE` on Windows), comparing native Windows stores case-insensitively. WSL uses Linux HOME and case-sensitive Linux paths scoped to the resolved distro. Never probe Linux homes synchronously from metadata projections.
- Use projections and fixed-cut pages for cold history and `skills/list` for pre-session catalogs. Calling `commands/list` or, before dsh 0.2.2, following a cold child activates the session.
- `session/create` reuses a named session only while blank. Resume through activation after checking the listed `cwd` against the Vault, since activation runs in the recorded directory.
- Core output is append-only. Divergent streamed attempts require invalidation and reload guidance. Cold hydration must recover committed messages after failed attempts. Discarding an auxiliary task or side chat releases its claim without deleting native transcripts.

## Turns and session tools

- Native streams have independent ordering and coalescing. Correlate requested turns by prompt request id, rebaseline owned jobs at turn completion and use native child catalog modes. Unknown state stays busy until reconciliation or bounded failure disposal.
- Steer only into a claimed, running requested turn. Otherwise native `mode: 'steer'` starts another turn. Acceptance requires a step boundary claiming the steer. Native cancel keeps its inbox, so withdraw unclaimed steers first. Only confirmed removal returns a steer as unsent.
- A whole-session Stop interrupts continuable children via `subagents/interruptByUser`. The resulting `subagent-settled` notice can wake the parent after the child ends. Wait within a bound for that child's notice to queue or be spliced into a running parent, then remove or cancel the resulting work. Another wake can start the parent first.
- A task-row Stop (`job/kill` or `subagents/interruptByUser`) allows the native wake. Target the published owner even after a turn resets the job baseline. Resolve spawned child names through the catalog. Show running continuable children and live jobs once their launching call returns, including a code-mode sub-call identified by `job/registered`. Let `job/settled` override a lagging `job/list`.
- Expose session tools only on chat presets, without shadowing native `send_message` or requesting native approval. Use one route per Host. Resolve `exec.agent.id` through the roster and check against the run captured at call arrival. Never hand a pending call to a newer run.
- Read the private endpoint file on every call because the route can change without a restart. Under WSL use the shared call-mode relay. Pass credentials only in the per-call relay environment, never generated code, argv or the Host environment (shell capture writes exports to disk). Keep stdin open until response or cancellation.

## Ephemeral sessions and forks

- For auxiliary tasks and side chats, the execution session alone decides whether to use ephemeral storage. Require ephemeral lifecycle, permission to skip persistence and a ready plugin on the Host lease. Fall back to native storage if the plugin is unavailable. An ephemeral identity ends with its process generation. Never resume it in another generation, re-fork it, archive or unarchive it.
- Decorate the mounted native persistence backend through its public extension point. Keep prefixed roots, token-claimed forks and their descendants in Host memory and out of durable storage, including projection caches, workspaces, archive and pin sets, spills, attachments, image variants and upload indexes. Leave inherited or shared durable images in place.
- The Host alone mints ephemeral ids and offers fork tokens. Serialize all forks within a process to prevent another fork claiming a token. A running source can be forked at an exact event prefix. Cancelling a wait cannot cancel the native fork. Never end it with a client deadline.
- A watchdog timeout always retires the shared process, ending every turn including the source's. On an ephemeral-capable process retire before token withdrawal for any failure other than a confirmed native refusal. After refusal, retire if the unclaimed token cannot be withdrawn. A completed fork's claimed token cannot be reused.
