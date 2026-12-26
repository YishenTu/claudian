# Cross-session messaging

Agents in one Claudian session can find other sessions, read them, send them messages, steer or interrupt their work, and start new sessions on any enabled provider. An agent can hand off a task, consult a session that already has the right context, or delegate work to a different model.

Agents use five tools for this. You don't call them yourself: ask the agent, for example "ask the Review session what it found" or "start a Codex session to write the tests".

For other Obsidian plugins that want to send prompts to sessions, see the [Plugin API guide](plugin-api.md).

## The tools

| Tool | What it does |
|---|---|
| `claudian_list_destinations` | Finds sessions and optionally lists projects, enabled providers, available models and reasoning levels. |
| `claudian_list_profiles` | Lists [profile](profiles.md) names, descriptions, provider ids, models, effort and permission modes, with a reason for unavailable profiles. `permissionMode` is `null` for providers without permission modes. Profile prompts stay private. |
| `claudian_create_session` | Starts a session with a task, now or at a set time, using a profile, explicit model options or new-tab defaults. |
| `claudian_send_message` | Sends a message to an existing session, now or at a set time. |
| `claudian_read_session` | Reads another session's prompts and final replies. |

### Listing sessions

`claudian_list_destinations` returns non-archived sessions by default, most recently active first. Each entry has the session's id, title, provider, last active time (`lastActivityAt`) and status.

| Status | Meaning |
|---|---|
| `idle` | Not working. |
| `running` | Working on a turn or background work. |
| `awaiting-user` | Waiting for you to answer a question or approval. |

- The session you are viewing is marked `active`, and the calling session is marked `self`. A session can message itself only at a set time.
- It returns 50 sessions by default. Set `limit` to any positive integer. `truncated` is set when more matches exist.
- `query` matches part of a title, ignoring case. With `includeArchived: true`, archived sessions appear with `archived: true`. Agents can read them but cannot message them.
- With `includeProviders: true`, it also lists the enabled providers with their models and reasoning levels, and marks the provider, model and reasoning level a new tab would use.
- Set `projectId` to list sessions in a specific project. See [Projects](projects.md).
- With `includeProjects: true`, it also lists the non-archived projects a new session can start in, and marks the calling session's project `current`.

### Sending a message

`claudian_send_message` returns as soon as the message is accepted, with the recipient's id, title, provider and a status. It does not wait for the recipient's turn or a reply.

| `mode` | Behavior | Status |
|---|---|---|
| `queue` (default) | Starts a turn or waits for the current reply and your queued input. Background tasks can continue. | `started`, `queued` |
| `steer` | Joins the recipient's running turn. Without a turn to join, or while the recipient waits for your answer to a prompt, it is queued instead. | `steered`, `uncertain`, or the `queue` statuses |
| `interrupt` | Stops the recipient's work like the Stop button, then delivers this message first. | `interrupted`, or the `queue` statuses when nothing was running |

- `uncertain` means a steer may or may not have reached the provider. It is never resent.
- An interrupt without text only stops the recipient: `interrupted`, or `idle` when nothing was running. An interrupt stops the recipient's main work only; a running side chat continues.
- After an interrupt, messages other agents had already queued are kept, and your own queued input returns to the composer.
- `steer` and `interrupt` need an existing session.

#### Sending at a set time

With `at`, the message is saved and sent at that time, for example to check on a build in an hour. `at` is a future date and time such as `2030-01-31T09:00`, in local time unless it has an offset. The result has `status: "scheduled"` and the time in UTC. A session can schedule a message to itself.

- When its time comes, the message joins the recipient's queue like any other. Until then, stopping the recipient leaves it in place.
- It is sent only while Obsidian is open, from the device that scheduled it. If the time passes while Obsidian is closed or the computer sleeps, it is skipped and reported like other undelivered messages. It may still go out up to 10 minutes late, for example after a restart.
- If the recipient is archived or deleted by then, the message is dropped and reported like other undelivered messages.
- `at` cannot be combined with `steer`, `interrupt`, `model` or `reasoning`.
- It is part of the sending agent's own work, so it is not in your [Scheduled](#scheduled-tasks) list. To cancel one, close Obsidian and remove its entry from `.claudian/mailbox/<device>.json`.

#### Starting a new session

`claudian_create_session` accepts a task in `text` and returns the session details as soon as the task is accepted. Replies are never forwarded automatically.

An agent can pass a [`profile`](profiles.md) by name, ignoring case. The new session uses that profile's model, effort, permission mode and prompt, even if the caller asks for approval and the profile skips it. An unknown or unavailable profile, or a name shared by several profiles, is rejected before creation with the usable names listed. `profile` cannot be combined with `provider`, `model` or `reasoning`.

Without a profile, omitted choices follow your new-tab defaults. An agent can pick a `provider` (which then needs a `model`), a `model`, and a `reasoning` level. Invalid choices are rejected with the valid options listed. A session started from a project member joins that project. An agent can pass a `projectId` to start the session in another project instead: its first turn uses that project's instructions and memory, and it appears with the project's sessions. An unknown or archived project is rejected before the session is created.

The new session records the session that started it, and the session list shows the two together. In the sidebar, sessions an agent started, and forks, fold under the session they came from, behind a collapsed row such as **2 Agent Sessions · 1 Fork**:

- A fold sits where its most recently active session would, and opens on its own while it holds the session you are in.
- A collapsed fold shows its sessions' combined status, such as running or waiting for input.
- A session keeps its own row when it is pinned, is in a different project, or is linked to different content. Folds stay within Pinned, Projects or Sessions, and nothing folds while you search. The compact history drop-up lists every session.
- Hovering a session shows which session started it and which sessions it started. Its menu offers **Open parent session** while that session is active.
- **Archive** and **Restore** on a session also move the sessions folded under it, except running ones, and say how many. A group's **Archive all sessions** includes the sessions folded in it. Deleting a session never deletes the sessions it started.

The link is stored as `origin` (`{ "kind": "session-tool" | "fork", "conversationId": "…" }`) in the session's `.meta.json`. It is written once, when the session is created. Sessions created before this version have no link and keep their own rows.

#### Starting a session at a set time

With `at`, the session is created at that time instead of now, and its task is sent then. The time works as for [messages](#sending-at-a-set-time). It needs a `title`, a short description of the task for your list, which the new session does not see. The result has `status: "scheduled"` and the time, but no session id yet.

With `repeatDays` too, such as `mon,wed,fri`, the task repeats on those days at the local time of `at`, in a new session each time. The result has the time of the first run.

- The profile, model options and project are checked when scheduling. The project the session would join now is saved with it. A profile applies with the settings it has when the session starts, even if you rename it. Without one, the model, effort and your default permission mode are saved too, so later changes to your defaults do not affect the task.
- The agent only sets the task up. From then on it is yours, in your [Scheduled](#scheduled-tasks) list, as if you had created it: the new session gets it as a plain prompt, without a sender or a link to the session that scheduled it.
- If the profile, model or project is no longer available by then, no session is created and Claudian shows you a notice. The session that scheduled it is not told.

#### Scheduled tasks

**Scheduled**, in the session sidebar or behind the calendar button above the composer, lists the tasks waiting for their time on this device: prompts you scheduled, and new sessions an agent scheduled. Point at one to send it now or delete it, or click it to change its title, text, recipient, model or profile, permission mode, project or time. Every task has a title, which is only for you and is never sent. A task whose time passed while Obsidian was closed is removed without being sent, and Claudian shows you a notice with its title.

A task can also repeat at one time on the weekdays you choose: open its send time and pick **Repeat**. The list shows it on the day of its next run, with a repeat symbol. To an existing session, it continues that conversation each time; otherwise it starts a new session for every run. A run that cannot be sent is reported with a notice, and one missed while Obsidian was closed is skipped silently. Either way the task runs again the next time. **Send now** runs it once more without changing its schedule, **Pause** stops it until you resume it, and **Delete** ends it. Repeating tasks are saved in `.claudian/schedules/<device>.json`, and only the next run of each is in the mailbox.

Use **+** to schedule a prompt of your own, for a new session or an existing one. It arrives as if you had typed it then. If its session, profile or project is no longer available by then, it is not sent and Claudian shows you a notice. A new session in a permission mode that asks can wait for your approval, so choose one that suits a task that runs while you are away.

#### Switching an existing session's model

With an existing session, the message runs on that session's own provider, model and
reasoning settings. An agent can pass `model` or `reasoning` to switch them before
the message is delivered. The model must belong to the session's provider. The
switch stays for the session's later turns and shows in its model controls. A
switch cannot be combined with `steer`. Invalid model or reasoning choices are
rejected before switching. Once a model switch commits, later cancellation or
delivery failure does not undo it.

A reasoning level chosen by an agent is saved with that session and leaves your default unchanged.

### Reading a session

`claudian_read_session` returns a session's transcript as Markdown: each turn's prompt and final reply, without tool calls, thinking, or a turn still running. Turns are numbered from 1.

- A read holds the latest turns that fit in 32 KiB, measured in UTF-8 bytes after JSON encoding. When `fromTurn` is greater than 1, the agent passes it as `beforeTurn` to page back.
- Claudian always returns the newest eligible turn in full, even if it exceeds the page budget. Providers may shorten long tool results. On Codex, a single turn over about 48,000 bytes loses its middle.
- A loaded session, in a tab or in the background, is read live; any other session is read from its stored history.
- Archived sessions can be read by id.

## How messages are delivered

Each session has its own mailbox. A queued message waits for the current turn, including an automatic reply, and any question or approval awaiting your answer. Your queued input always goes first. Background subagents, shell tasks and side chats can keep running between turns. If a provider needs to finish stopping, apply a permission change or restart after an external history change before it can take a new prompt, the message waits.

`started` means the mailbox began preparing the message. `queued` means the mailbox accepted it to send later. Neither confirms that the provider received it.

If Claudian drops a message before delivery, the sender's next successful session tool call includes `undeliveredMessages`, for example `[{"sessionId":"recipient-id","count":2}]`. The report appears once, and holds only recipient IDs and counts. Claudian does not report a message as lost when delivery is uncertain.

Waiting messages survive a reload or quit. Claudian saves them, with their text, in `.claudian/mailbox/<device>.json` in the vault, and removes each one just before sending it. Each device has its own file and sends only from that one. The next time the vault opens, Claudian sends what is still waiting, in the same order and without opening tabs. A message that was being sent when Obsidian closed is not sent again, since it may have arrived.

- Messages are delivered one per turn, in arrival order, and are never merged with each other or put into the composer. Interrupts go ahead of ordinary messages, the newest first.
- A recipient that isn't open in a tab is loaded in the background without opening one.
- Stopping, archiving or deleting a session drops its pending messages. Claudian shows a notice naming the senders whose messages could not be delivered.
- A message from another session does not clear the recipient's unread mark.
- If the recipient asks for a permission or a question during the turn, the turn waits until you answer on screen.

## Received messages

A received message shows a **From session:** line with the sender's title, linking to the sender. The line survives history reload.

The agent sees the message wrapped in `<session_message from="…" session_id="…">`, with a note that replying is optional unless it sent the message to itself. It replies only when a response is needed, by sending a message back to that `session_id`.

## Tool cards

| Tool | Card |
|---|---|
| List destinations | The returned sessions, linking to each, with the calling session marked **This session**. |
| List profiles | Profile names, descriptions and any reasons they are unavailable. |
| Create session | A link to the new session, or its send time when it is scheduled, the requested profile or model options and the task. |
| Message session | The recipient, any send time, requested model and reasoning, the delivery mode and the full message. A stop without a message is titled **Stop session**. |
| Read session | The session and the returned turn range. The transcript itself stays with the agent. |

## Pointing an agent at a session or profile

- **@ mentions:** type `@` in the composer and pick a Claudian session. The agent receives the session's title, id, provider and last update, and reads it with `claudian_read_session` when it needs the content.
- **Profiles:** pick a profile from the same `@` list. The agent receives its name and description. This leaves the current session unchanged.
- **Copy session ID:** in a session's menu in the session list, choose **Copy session ID** and paste it into your prompt. It is offered for non-archived sessions.

## Availability

The tools are available in main chat and side chat sessions on these providers:

| Provider | Notes |
|---|---|
| Antigravity | |
| Claude Code | |
| Codex | A thread keeps the tools it started with. Threads created before the session tools have none; older threads may lack the read tool, the send modes, project options, profiles, the create tool or newer search filters. Start a new session to get the current tools. |
| DeepSeek Harness | |
| Grok Build | |
| OpenCode | |
| Pi | |

- On providers or threads without the read tool, an @ mention still carries the session id, but the agent cannot read the session.
- Calls that Claudian cannot tie to a running chat session are rejected with "Session tools are only available in Claudian main chat sessions with the default tool policy." For example, a Codex fork or a session on a shared OpenCode or DeepSeek Harness process may see the tools listed without being bound to a Claudian chat; its calls fail.
- A side chat acts as its parent session: its `self` entry and the sender of its messages are the parent, so it cannot message its own parent. A side chat on a draft that hasn't been sent yet has no session tools.
- Antigravity, OpenCode, DeepSeek Harness and Grok Build sessions reach the tools through a listener that accepts connections from 127.0.0.1 only.
