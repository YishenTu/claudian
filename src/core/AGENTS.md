# Core constraints

- Provider lifecycle leases fence provider-wide transitions; they must not acquire tab turn state. Registries must not absorb registered-service lifecycle/storage.
- Callers resolve system instructions to literal text with the shared core prompt builders. Adapters deliver that text through native transport/replacement mechanics and kind-specific protocol framing; they never build, substitute or select prompts, or read prompt settings.
- Inline Edit has a separate shared explicit prompt with host-provided date/Vault path. Do not append Custom Instructions; keep tool guidance capability-based.
- New Linked content references use normalized path-only shape, excluding the Vault root. A directory reference changes neither CWD nor recursive ingestion.

## Provider policy

- Explicit execution model/reasoning choices are authoritative: adapters may translate or validate them, but cannot silently substitute saved/default effort. Null reasoning means no explicit override; omitted reasoning permits auxiliary defaults. High is the default effort; never silently choose another effort as a default.
- Check the owning capabilities, registration, and UI config through `ProviderRegistry` and `ProviderWorkspaceRegistry` before sharing behavior across providers.
- App/features may store opaque provider state but may not interpret native session/checkpoint fields. Providers normalize native payloads at the core boundary.
- Conversation metadata and opaque provider state never persist inline binary/base64 payloads (including `ToolResultDetails.resultImages` data); native transcripts keep the bytes.
- A provider that keeps a prompt reports its native user id even when Stop ends the turn before any output, so chat can withdraw it by a conversation-only rewind and return it to the composer. Exceptions: a Stop within the instant before Claude echoes the prompt, Codex reports its user item, or OpenCode answers the prompt's admission leaves the prompt as stopped.
- Prompt context comes only from the native session: Claudian never replays its own transcript into a prompt, so a send without a resumable or forkable native session starts fresh with the user's input.
- Live output and history replay remain separate. Application metadata changes never edit or delete native history files; explicit native session operations belong to providers.
- Persisted provider settings require runtime decoding; invalid permission/tool/sandbox modes fail closed. Writers merge provider-owned configuration.
- Session tools have one neutral contract: providers expose them only to sessions configured with a session-tool port and call them through `invokeSessionTool`, which denies every policy except `provider-default`. Claudian auto-approves them: any native approval request for them is allowed without prompting the user. The loopback endpoint binds 127.0.0.1, rejects browser `Origin`s and foreign `Host`s, and carries caller identity only in unguessable, revocable route ids.
- Runtime-discovered commands are read-only. Auxiliary queries own their sessions, cancellation, and interactions independently from chat; a provider may share its own process across consumers.
- The shared model catalog owns selection policy; providers retain discovery, native metadata, and persistence. Only selected models persist. Startup fills missing selected-model reasoning metadata through provider-native discovery; no hardcoded model effort migrations. Started conversations keep an unavailable selection visible as unavailable rather than silently defaulting; blank drafts and the new-session default move to their provider's first enabled model, staying unavailable only while that provider lists none.
- Explicit selected-model order is durable user preference, including a full-list order; do not collapse it to legacy null/native-default ordering. Chat options, the toolbar, settings, and default resolution preserve that order.

## Persistence and model resolution

- Device metadata and host-scoped provider settings use one durable filesystem-safe installation key. Do not derive another identity or initialize the namespace before the seed is durable.
- Native sessions belong to the provider CLI. Claudian never changes a conversation's binding in reaction to the environment or the harness: a runtime-input change (the whole configured environment, CLI path, execution target) only restarts the runtime; execution errors keep the binding; history reads only read and never retire or restore a binding by transcript availability. A missing native session fails the send with the localized `sessionUnavailable` error and leaves the record and binding untouched. A vault move keeps bindings too: Claude Code resumes a session from another project directory. Only user actions (rewind, fork, compact, delete) change bindings. History-only locators written by earlier versions stay readable under the current store roots.
- Historical provider ownership does not imply enabled-model availability. Readers expose the stored model until the repository durably adopts `modelToPersist`.
- Alias canonicalization cannot choose a fallback. Fallback uses explicit registry blank-tab display order, not registration order, alphabetic order, or current settings projection.
- Title generation uses the global title-model selection independently from chat. Auxiliary continuation remains provider-owned even when core owns orchestration/parsing.
