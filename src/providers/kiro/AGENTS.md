# Kiro Provider

This module implements Kiro CLI as an AI agent provider for Claudian.

## Overview

The Kiro provider enables users to interact with Kiro CLI directly within Obsidian through
Claudian's chat interface. It communicates with `kiro-cli acp` via the Agent Client Protocol
(ACP) over stdio, using JSON-RPC 2.0 — the same shared `src/providers/acp/` infrastructure the
Grok provider uses.

**Everything in "Verified against a real build" below was checked by hand against a real
`kiro-cli 3.9.0` installation during implementation, not assumed from documentation.** `kiro-cli
acp` is undocumented in `kiro-cli --help` (it doesn't appear in the top-level command list) but
is fully functional; its own `kiro-cli acp --help` describes it. Re-verify these facts against
whatever `kiro-cli` version is installed if anything here stops matching reality — a CLI this
actively developed can change its wire format between releases.

## Architecture

```
src/providers/kiro/
├── registration.ts          # Provider module registration
├── capabilities.ts          # Provider capability flags
├── types.ts                 # Type definitions, fallback model list
├── config.ts                # Configuration encoding/decoding, model catalog persistence
├── settings.ts               # Settings accessors
├── KiroModelPolicy.ts        # Model selection logic (ProviderModelPolicy)
├── permissionModes.ts        # Permission mode definitions and enforcement decision
├── app/
│   ├── KiroCLIResolver.ts         # Auto-detection + validation of the kiro-cli binary
│   └── KiroWorkspaceServices.ts   # Workspace-level services (CLI resolver, model catalog, settings tab)
├── env/
│   └── KiroSettingsReconciler.ts  # Environment reconciliation
├── execution/
│   ├── KiroExecutionBackend.ts    # Creates one session per conversation
│   ├── KiroExecutionSession.ts    # Native process lifecycle, prompt turns, cancellation, model/mode application
│   └── KiroExecutionNativeConnection.ts  # ACPNativeProcess wrapper for `kiro-cli acp`
├── normalization/
│   └── kiroToolNormalization.ts   # Maps kiro-cli tool names to Claudian's shared TOOL_* constants
├── history/
│   ├── KiroConversationHistoryService.ts  # Session resume id, model-selection recovery, reopened history
│   └── KiroHistoryStore.ts                # Reads kiro-cli's saved transcript (`messages.jsonl`)
├── runtime/
│   ├── KiroExecutionContext.ts     # Execution working-directory resolution
│   ├── KiroCLIInstallation.ts      # CLI install probe for the settings UI
│   ├── KiroModelDiscoveryService.ts # Runs `kiro-cli chat --list-models --format json`
│   └── KiroModels.ts                # Wires discovery into the shared ProviderModelCatalogController
└── ui/
    ├── KiroChatUIConfig.ts   # Chat UI customization (icon, permission modes)
    └── KiroSettingsTab.ts    # Settings panel: enable toggle, CLI path, agent engine, models, env vars
```

## Key Dependencies

- **Shared ACP Infrastructure**: Reuses `src/providers/acp/` for JSON-RPC communication
- **Core Provider Types**: Implements interfaces from `src/core/providers/types.ts`
- **Shared Model Catalog**: Reuses `src/core/providers/models/ProviderModelCatalog.ts`'s
  `ProviderModelCatalogController` rather than a bespoke coordinator

## Communication Flow

1. Claudian spawns `kiro-cli acp --agent-engine v3`
2. Sends `initialize` request with client capabilities
3. Creates session with `session/new`
4. Sends prompts with `session/prompt`, receives streaming `session/update` notifications
5. Handles tool approvals via `session/request_permission` request/response (when `kiro-cli`
   actually asks — see "Permission requests" below)

## Verified against a real build (kiro-cli 3.9.0)

- `kiro-cli acp --agent-engine v3` really is a persistent bidirectional JSON-RPC agent process.
  `initialize` → `session/new` → `session/prompt` match this module's types exactly, including
  `session/update` notifications shaped as `{sessionUpdate: 'agent_message_chunk' | 'tool_call' |
  'tool_call_update' | 'available_commands_update' | 'config_option_update' | ...}`.
- The server also sends many `_kiro/*` top-level notifications (`_kiro/mcp/status`,
  `_kiro/sessions/changed`, `_kiro/governance/state`, `_kiro/system/notify`, etc.). The shared
  `JSONRPCTransport.handleNotification` silently drops notifications with no handler. Only
  `_kiro/mcp/status` is handled (see "MCP Server Sign-in" below).
- **`session/set_model` is broken on this build**: it returns a JSON-RPC internal error
  (`"[PersistenceClassification] Ext method \"session/set_model\" has no persistence
  classification"`). The real way to change the model for the V3 engine is
  `session/set_config_option` with `configId: "model"`, `value: "<model id>"` — the model list
  appears as the `"model"` entry of the session's `config_option_update` notifications, not a
  separate ACP `models` field (that field was absent on `session/new` in this build).
  `KiroExecutionSession#applyModelSelection` uses `setConfigOption`, never `setModel`.
- `kiro-cli`'s own workflow modes (the `"mode"` config option: `vibe`, `spec`, `quick-spec`,
  `bug-fix`, `plan`, `autonomous`, plus any custom agents) are a different axis from ACP's
  generic session modes and from Claudian's permission modes. One of those values, `"plan"`, is
  a real "Plan-only mode... without making any changes" — `KiroExecutionSession` best-effort sets
  it via `setConfigOption('mode', 'plan')` when Claudian's Plan permission mode is selected, but
  never switches back on its own (the user may have deliberately picked `spec`/`bug-fix`/a custom
  agent, and guessing a mode to restore would discard that choice).
- `kiro-cli chat --list-models --format json` returns `{"models": [{"model_id", "model_name",
  "description", "context_window_tokens", "rate_multiplier", "rate_unit"}, ...]}` — snake_case,
  and with no `supportsReasoning`/`reasoningEfforts`/`defaultModelId` fields. The real per-model
  effort levels only show up in the live `config_option_option`'s `model` entry
  (`_meta.kiro.effortLevels`/`defaultEffortLevel`/`hasEffort`), which requires an active session;
  `KIRO_EFFORT_LEVELS`/reasoning-effort application is therefore not wired from this CLI listing.
- Real tool calls observed: `{title: "Write File", kind: "edit", rawInput: {path, text}}` for a
  file write. `rawInput`'s shape is `{path, text}`, not the guessed `{command: "create", ...}`
  — `kiroToolNormalization.ts`'s `fs_write`/`command`-based special case is speculative and, per
  this observation, likely dead in practice; the generic ACP `title`/`kind` fallback (which does
  fire here, rendering as "Write File" / edit) is what actually carries the useful information.
- **No `session/request_permission` was observed even for a file-write tool call**, on either
  the ACP path or `kiro-cli chat --no-interactive`. This installation has an `"approve-for-me"`
  permission preset active (visible in `session/new`'s response under
  `result._meta.kiro.presetStores`), which appears to auto-approve before the ACP client is ever
  asked. This module's permission handling (`ACPInteractionController`, `decideKiroPermission`) is
  still correct ACP-protocol behavior and will matter for an installation without such a preset,
  but it has not been exercised against a real approval prompt. Treat the approval UI path as
  implemented-but-unverified until tested on a build/config that actually asks.
- `kiro-cli` has **no bidirectional "ask while running" channel in `--no-interactive` one-shot
  mode** (`kiro-cli chat --no-interactive --output-format stream-json`) — that mode is a
  separate, simpler one-shot CLI invocation per turn with `--resume-id` for continuity, and is
  not what this provider uses. This module always drives `kiro-cli acp` instead, which is the
  real persistent ACP server.

## Reopened Conversation History

Claudian stores only conversation metadata; every provider rebuilds messages from its native transcript. kiro-cli 3.9.0 saves each session at `~/.kiro/sessions/<workspace folder>/<session id>/messages.jsonl`, one `{id, timestamp, payload}` entry per line. The workspace folder name is derived from the workspace path in an undocumented way, so `KiroHistoryStore` finds a session by its id alone. Visible entries are `user`, `assistant` (`operationType` `Say` or `Reasoning`; encrypted reasoning is a bare `...`), `tool_call`, `tool_result` (`success: false` is an error, `status: "denied"` is blocked), `usage_summary` (`elapsedTime` in ms), and `turn_end` (`stopReason` `end_turn`, `cancelled` or `error`). Everything else is bookkeeping. Re-check this format when kiro-cli is upgraded.

## MCP Server Sign-in

kiro-cli loads the MCP servers in `~/.kiro/settings/mcp.json` itself; Claudian sends `mcpServers: []`. A server that needs OAuth (Miro, for example) reports `failedAuthorization: true` and an `authorizationUrl` in `_kiro/mcp/status`, about 0.6 s after `session/new`. Each `kiro-cli acp` process registers a new OAuth client with its own localhost callback port, so a sign-in done in another Kiro client does not carry over, and the link only works while that process runs. `KiroExecutionSession` shows each https link once as a warning notice in the turn that is showing output, holding links that arrive before live output, and drops a link once the server stops asking. Whether the server's tools reach the same turn after sign-in is unverified; the notice asks the user to send the message again.

## Session Notification Handling

The shared `ACPRequestedTurn` (from `src/providers/acp/`) normalizes every `session/update`
notification — message chunks (text, thinking, user), tool calls and updates, and usage — into
Claudian's provider-neutral execution events. `KiroExecutionSession#handleNotification` just
forwards each notification to `active.turn.handleUpdate(...)`; no provider-specific
re-implementation was needed because ACP's `agent_message_chunk`, `agent_thought_chunk`,
`tool_call`, and `tool_call_update` updates are protocol-standard and match real `kiro-cli`
traffic (see above).

## Permission Modes

`permissionModes.ts` implements Claudian's YOLO/Safe/Plan modes entirely on the client side
through ACP's standard `session/request_permission` channel (`decideKiroPermission`), the same
way the Grok provider found it had to for its own modes — a native agent's own config/mode
system is not guaranteed to line up with the client's permission semantics. This is a deliberate
deviation from the requirements' literal `--trust-all-tools` CLI-flag wording: that flag is
documented as **V2-engine-only** on `kiro-cli acp --help`, so passing it for the default V3
engine would do nothing (or risk an unrecognized-flag failure on some build), where the ACP
permission channel is guaranteed by the protocol regardless of engine version.

## Model Discovery and Selection

Two independent mechanisms, because they answer different questions:
- **Settings-page listing** (no session required): `KiroModelDiscoveryService` runs `kiro-cli
  chat --list-models --format json` and feeds `KiroModels.ts`'s
  `ProviderModelCatalogController` (the same shared catalog controller Grok/Pi use).
- **Mid-conversation selection**: `KiroExecutionSession#applyModelSelection` calls
  `session/set_config_option` with `configId: "model"` on the live session (see "Verified
  against a real build").

## Adding Features

When adding new functionality:
1. Follow patterns from `src/providers/grok/` (also ACP-based)
2. Use shared ACP components from `src/providers/acp/`
3. Update capabilities in `capabilities.ts` if adding new features
4. If a flag or RPC's real behavior matters, verify it against an installed `kiro-cli` rather
   than trusting `--help` text alone — `kiro-cli acp` itself is proof `--help` doesn't list
   everything, and `session/set_model` is proof a documented RPC can still be broken.
