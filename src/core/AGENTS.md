# Core constraints

- Provider lifecycle leases fence provider-wide transitions. A transition invalidates leases unless explicitly preserved. Pass the received scope as `parentScope` to nested transitions so re-entry fails before acquiring more locks. Keep tab turn state out of the registry. Registries must not absorb registered-service lifecycle or storage.
- Callers resolve system instructions to literal text with the shared core prompt builders. Adapters deliver that text through native transport/replacement mechanics and kind-specific protocol framing; they never build, substitute or select prompts, or read prompt settings.
- Inline Edit has a separate shared explicit prompt with the Vault path and current date. Do not append Custom Instructions. Keep tool guidance capability-based.
- `InlineEditService` owns the read-only conversation. Send editor context only on its first turn. Follow-ups can include newly mentioned files. Report lost continuity before starting over, and include editor context again on a fresh attempt.
- New Linked content references use normalized path-only shape, excluding the Vault root. A directory reference changes neither CWD nor recursive ingestion.

## Messaging

- Messages between sessions, and from any other sender, are one way: the sender hands one over, Claudian routes it, and delivery is a prompt to the recipient. Never route a recipient's reply, result or failure back to the sender, including from a session to the one that started it. An agent that needs to answer sends its own message, so tell it where to reply only when the sender can receive messages. A sender that needs the outcome reads the recipient's session.
- The one exception is about delivery, not the answer: report messages that were definitely dropped before delivery.

## Provider policy

- Explicit model and reasoning choices are authoritative. Adapters may translate or validate them, never replace them with saved defaults. Null reasoning omits the native override. Only omitted reasoning permits auxiliary defaults. Default to High wherever supported. Provider policy owns constraints such as fixed effort or Off-only support.
- Check capabilities, registration and relevant UI configuration through `ProviderRegistry` and `ProviderWorkspaceRegistry` before sharing behavior. App and core resolve selections through provider model policy without consulting chat UI.
- App/features may store opaque provider state but may not interpret native session/checkpoint fields. Providers normalize native payloads at the core boundary.
- Conversation metadata and opaque provider state never persist inline binary/base64 payloads (including `ToolResultDetails.resultImages` data); native transcripts keep the bytes.
- A provider that retains a prompt reports its native user id even when Stop precedes output, so chat can rewind that prompt. If Stop beats Claude's echo, Codex's user item or OpenCode's admission response, leave the prompt stopped without a confirmed id.
- Prior turns come only from the live, resumed or forked native session. Never replay Claudian's transcript as input. Start fresh with the user's input only when there is no binding or fork source.
- Live output and history replay remain separate. Application metadata changes never edit or delete native history files; explicit native session operations belong to providers.
- Decode persisted provider settings at runtime and merge provider-owned configuration on write. Invalid permission, tool and sandbox modes fail closed. A saved permission mode belongs to its provider. Only `commitProviderSettingsChange` changes it. Persisting the top-level projection may seed a missing mode but must never overwrite a saved one or carry another provider's mode across a switch.
- Preserve native approval choices and resolve the exact selected value, including its scope and metadata. Never infer approval from option order or from a label.
- Bind session tools only to sessions with a session-tool port. Auto-allow their native approval requests without prompting. Separately, call through `invokeSessionTool` with the policy and cancellation lifetime of the work that owns the call. Reject unbound calls and any policy except `provider-default`, even when a fork or shared process exposes the tools.
- The loopback endpoint binds 127.0.0.1, rejects browser `Origin`s and foreign `Host`s, and carries caller identity only in unguessable, revocable route ids.
- Runtime-discovered commands are read-only. Auxiliary queries own their sessions, cancellation, and interactions independently from chat; a provider may share its own process across consumers.

## Model selection

- The shared model catalog owns selection policy. Providers retain discovery, native metadata and persistence. Persist only selected models. At startup, fill missing reasoning metadata through native discovery. Do not hardcode effort migrations.
- Explicit selected-model order is durable user preference, including a full-list order. Never collapse it to legacy null/native-default ordering. Preserve it across chat options, the toolbar, settings and default resolution.
- Keep unavailable stored selections visible on started conversations. For a required profile, preserve its ID and report unavailability. For a blank draft without a profile whose provider is still enabled, replace an unavailable model with that provider's first enabled model. Keep the selection if the provider has none.
- Alias canonicalization cannot choose a fallback. When choosing among providers for a blank tab, use the registry's explicit display order, independent of registration order, alphabetic order and the current settings projection.
- Title generation uses the global title-model selection independently from chat. Auxiliary continuation remains provider-owned even when core owns orchestration/parsing.

## Persistence

- Device metadata and host-scoped provider settings use one durable filesystem-safe installation key. Do not derive another identity or initialize the namespace before the seed is durable.
- Keep native bindings across Vault moves, runtime-input changes (entire configured environment, CLI path, execution target), execution errors and history reads. Restart the runtime for changed inputs. Never retire or restore a binding based on transcript availability. Report a missing bound session as `provider-session-missing` for the localized `sessionUnavailable` message, leaving the record and binding intact.
- Keep bindings unchanged except for an authoritative native session update during execution or a user operation such as rewind, fork, compact or delete.
- Keep older history locators readable under trusted store roots. Use `modelRecoverySource` only to recover a model. Never promote either to a live binding or resume target.
- Historical provider ownership does not imply enabled-model availability. Readers expose the stored model until the repository durably adopts a replacement, using `modelToPersist` when supplied.
