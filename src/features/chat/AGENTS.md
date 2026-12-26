# Chat constraints

## Session ownership and release

- Conversation, persisted tab identity, runtime tab, hydration, and provider execution have independent lifetimes. Layout/selection/hydration cannot create provider execution, rewrite durable identity, or cancel another tab's turn.
- The main-owned session pool owns execution across tab rebind and view close. A detached draft is disposed when idle unless a presentation holds it (`holdDraft`) to reattach by its session key. Reserve exclusive attachment before awaiting hydration. Detach with the exact issued handle. Only Stop (including an admitted session-message interrupt) or plugin shutdown cancels admitted session work.
- Idle release of provider resources runs independently of attachment. Detached main models release only after queued input, interactions, saves and auxiliary work settle. Release repository history through its guarded cache API too. Compact selections and review attention survive model release.
- When native history changes outside Claudian, invalidate cached history and the live provider session together. Flush dirty history before replacement. Retry a declined release at the next check.
- Refuse main composer sends until a conversation's history has first loaded, and during the check and reload. Leave the draft for the user to send again. After a failed reload, keep refusing sends until a retry succeeds. Mailbox deliveries wait for the check and can retry the load before delivery.
- A conversation deleted from inside its own turn retires its session only after the turn settles, so queued and unsent input reaches the attached composer before the tab resets. The pool disposes a deleted conversation's session once it is detached and idle; unreachable unsent input is discarded with it.

## Layout, restoration, and shutdown

- Only compact layouts present retained tabs. Entering wide unloads tabs to identities, holding blank draft sessions by key. The viewer slot shows one replaceable preview. Wide navigation never assembles a narrow tab, and input, pin and fork never retain a wide preview. Unsent text belongs to its session runtime (`drafts`), and an attached composer only shows it. Never keep a copy per view or in the evictable model. In main, an edited prompt or a side command keeps the composer to itself; the store sets other returned input aside until it leaves.
- Leaving wide hands the shown session back to its narrow tab or turns the preview into one. Finish closing other previews before exposing controls that could target closing tabs.
- Persist view-scoped tab identities only, never composer drafts, hydrated messages, DOM, turns, or lifecycle values. Exception: an active preview persists with a `preview` marker so the wide selection survives reload; it restores provisional only in the wide layout. Restore inactive tab identities before one final activation.
- Restore waits for Obsidian's state delivery and layout readiness. Same-instance reopen uses the finalized shutdown snapshot. A new leaf may use the vault-local snapshot only when restoration is enabled, the delivery omits `tabWorkspace`, and no other Claudian leaf is open. Versioned snapshots reject malformed/duplicate identities as a whole. Adopt metadata for all tab identities selected by the restore policy before restoring them; deferred history scanning owns other sessions.
- View shutdown joins navigation and in-progress conversation creation before sealing its tab identity snapshot; it never drains running responses. Plugin shutdown fences the pool synchronously and drains detached sessions before provider teardown. While restoration is pending, its full plan remains the persistence authority, not partially assembled membership.

## Submission and delivery

- First canonical input freezes Linked content for both creation and provider context, and the blank draft's project seed for creation. Create failure restores the draft; post-create failure leaves a locked conversation whose retry is still the first turn. Later/steered/compact turns must not resend it through a mutable sent flag.
- Blank-tab provider transitions serialize and roll back to the last stable draft. Model-picker intents affect only the selected tab/conversation and the future-tab seed; existing tabs must not subscribe to that seed.
- Conversation authority is revalidated after session preparation immediately before provider handoff. Superseded preparation cannot install or publish resources.
- A steer or async answer returns to the composer or queue only when definitely unsent; accepted or uncertain delivery is reconciled from provider echo/history and never resent.
- Fork only from the settled transcript, including for side chats. An in-progress reply may already have a native id. Exclude its entire turn and revalidate the source binding across every await.
- A rewind must keep every turn the transcript retains. Pass the previous reply id only from the immediately preceding turn. Providers cutting after that reply must decline if it has no id.
- On user Stop, withdraw an unanswered main prompt only after a successful conversation-only rewind. Exclude compaction, mailbox deliveries and direct answers to async questions. Keep the prompt if any output arrived, a steer may have reached the provider or removal is unconfirmed. Restore withdrawn input ahead of queued follow-ups.
- Render and submit the same destination-owned model, reasoning, permission mode and service tier. Never rederive them from provider defaults at submission. Preserve the user's tier preference across models with different available tiers. Keep the last finite effort for the Persistent toggle per destination and model across toolbar recreation.
- One composer serves every destination, and its target is derived from presentation state rather than a separately mutable selection. User-originated sends and cancels resolve the target when they run; internally queued main work keeps the owner it was admitted with and must never read the current target at dispatch.
- Provider command discovery runs only on demand for the active tab (live session snapshot first, then an isolated metadata probe); it never runs eagerly and cannot create chat sessions.

## Session messages and plugin API

- Session tools and the plugin API send to existing sessions through one path in `SessionMessagingService`. Keep rules specific to one kind of sender with that caller, not in the shared path or the mailbox. An interrupt without text is a session operation, not mail.
- The recipient's mailbox owns session messages as queued main work. Ordinary entries wait for main turns (including automatic replies), user input and interactions. Independent tasks and side chats do not block delivery. Never merge them with composer input or return them to it. Retry only definitely unsent entries. Pending entries stay saved until just before provider handoff, so shutdown keeps them for the next launch and an entry that may have arrived is never sent again. After shutdown begins, only the next launch may send or drop a saved entry. Stop, archive and deletion discard pending entries. Report definite drops to senders.
- A timed message belongs to no queue until it is due. Then it goes through the shared send path and is saved again as a pending entry under the same id, so it is never lost or sent twice. Stop does not affect it before that. Drop and report it if its recipient is gone or archived when due.
- A session-message steer joins the running turn through the steering owner. Only a definitely unsent steer falls back to the mailbox. Only an admitted interrupt may stop the recipient's main work. Keep waiting entries behind it and leave side chats running.
- For the public contract in `docs/plugin-api.md`, require `allowPluginAPIActions === true` for every call, reads included, and for every workspace event. This setting does not govern agent session tools.

## Presentation

- Open approvals with no option selected. Providers can list Allow first, so Enter carried over from the composer must not grant approval.
- A transcript renders only a suffix that starts at a prompt; earlier messages render on request through `MessageRenderer`. A DOM lookup miss can mean an unrendered earlier message: reveal it through the renderer or skip presentation, never fall back to the current reply.
- Open response blocks, tool/subagent records, and pending interaction answers must survive absent presentation. Detach cancels view jobs and releases DOM; it does not finalize blocks or settle requests.
- Each transcript presentation's `TranscriptFollow` (owned by its `MessageRenderer`, main and side chat alike) is the only owner of follow intent and of writes that move the reader to the end. Session-level code keeps no scroll state and requests no follow; arrivals use `holdArrival`, the user's own send `reveal`, opening `land`.
- Deferred presentation work (indicators, prompt resumes, scheduled renders) is fenced by the stream generation that scheduled it; never apply it to whichever turn is current.
- In chat, only enabled, closed widget fences in assistant reply text may run. In notes, require a closed widget fence in the Markdown section and the same widget setting. Keep user, thinking, tool and task-panel fences as code. Streaming may preview markup, but scripts wait for the closing fence. An unfinished fence ends as code. Final rendering must not rerun an unchanged live widget.
- Preserve both sandbox frames in `widgetDocument.ts`. The outer frame's `frame-src 'none'` blocks inner self-navigation. Trust messages only from the outer frame's window. Load only declared bundled libraries.
- Model selection alone must not change displayed context usage. Retain the previous complete report until the new model reports a usable window; never combine one model’s token count with another model’s window.
