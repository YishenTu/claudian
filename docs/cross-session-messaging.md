# Cross-session messaging

Agents in one Claudian session can find other sessions, read them, send them messages, steer or interrupt their work, and start new sessions on any enabled provider. An agent can hand off a task, consult a session that already has the right context, or delegate work to a different model.

You can ask the agent to use these tools. For example, try "ask the Review session what it found" or "start a Codex session to write the tests".

For other Obsidian plugins that want to send prompts to sessions, see the [Plugin API guide](plugin-api.md). To have prompts sent for you at a set time, see [Scheduled tasks](mail.md#ask-an-agent-to-schedule-a-task).

## The tools

| Tool | What it does |
|---|---|
| `claudian_list_destinations` | Finds sessions and optionally lists projects, enabled providers, available models and reasoning levels. |
| `claudian_list_profiles` | Lists [profiles](profiles.md) in your saved order, including names, descriptions, provider IDs, models, effort, permission modes and any reason a profile is unavailable. `permissionMode` is `null` for providers without permission modes. Profile prompts stay private. |
| `claudian_create_session` | Starts a session with a task, using a profile with optional model or effort adjustments. |
| `claudian_send_message` | Sends a message to an existing session, now or at a set time. |
| `claudian_inbox` | Sends you an [inbox message](mail.md#the-inbox-tool) and lets the calling session list and read its own threads. |
| `claudian_schedule` | Lists, creates, updates, pauses, resumes and deletes [scheduled tasks](mail.md#the-schedule-tool) on this device. It cannot access private mail. |
| `claudian_read_session` | Reads another session's prompts and final replies. |
| `claudian_context` | Reads the current session’s context. In [Experimental Chat](#experimental-chat), it also manages task context. |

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

With `at`, the message is saved and sent at that time, for example when an agent waits for new notes to finish syncing. `at` is a future date and time such as `2030-01-31T09:00`, in local time unless it has an offset. The result has `status: "scheduled"` and the time in UTC. A session can schedule a message to itself.

- When its time comes, the message joins the recipient's queue like any other. Until then, stopping the recipient leaves it in place.
- It is sent only while Obsidian is open, from the device that scheduled it. If the time passes while Obsidian is closed or the computer sleeps, it is skipped and reported like other undelivered messages. It may still go out up to 10 minutes late, for example after a restart.
- If the recipient is archived or deleted by then, the message is dropped and reported like other undelivered messages.
- `at` cannot be combined with `steer`, `interrupt`, `model` or `reasoning`.
- It is part of the sending agent's own work, so it is not one of your [scheduled tasks](mail.md#ask-an-agent-to-schedule-a-task). Agents are told to use it only for a wait they decide on themselves, and to create a task when you ask for a time or a repetition. To cancel one, close Obsidian and remove its entry from `.claudian/mailbox/<device>.json`.

#### Starting a new session

`claudian_create_session` accepts a task in `text` and returns the session details as soon as the task is accepted. Replies are never forwarded automatically.

The optional `intent` tells Claudian how the session relates to the current work.

| Intent | What starts |
|---|---|
| `delegate` (default) | A child session. In Experimental Chat it is a worker sharing the orchestrator's project, task folder and `Task.md`. In an ordinary chat it is an ordinary delegate. |
| `new_chat` | An independent conversation. With Experimental Chat enabled it starts a new orchestrator with no registered task folder. Otherwise it starts an ordinary chat. |
| `quick_chat` | An independent ordinary chat, even when Experimental Chat is enabled. |

All three start in the background. The first message identifies the sender so the recipient can reply. Independent chats have their own rows and no parent. For example, ask for a review of the current work with `delegate`, start planning a separate release with `new_chat`, or request a translation in its own `quick_chat`.

Omit `projectId` to inherit the caller's current project. To start independent work in another project, supply its `projectId` with `new_chat` or `quick_chat`. The first turn uses that project's instructions and memory. Claudian rejects unknown or archived projects and attempts to place a worker outside its task's project.

In both Quick Chat and Experimental Chat, the agent follows explicit profile or model requests. When choosing a delegate itself, the agent checks `claudian_list_profiles` and matches the task against descriptions. It skips unavailable profiles and blank descriptions. The tool omits profile prompts.

- Pass a [`profile`](profiles.md) by name, ignoring case. Claudian rejects unknown or ambiguous names before creating a session.
- Omit `profile` to use **Delegation fallback** for a delegate or **New chats** for an independent session. A model-only request overrides the model on that starting profile.
- A `model` or `reasoning` override preserves the profile’s instructions. A valid replacement model can be used even when the saved model is unavailable. Supplying `provider` requires a `model`.
- The new session uses the profile’s permission mode independently of the caller. Changing providers uses the new provider’s default permission mode.

In Quick Chat and Experimental Chat, the sidebar groups all delegates under the original chat. If a chat delegates to a reviewer and the reviewer delegates to a fact-checker, select the small chevron and count beside the original chat to see both in one list. **Open parent session** on the fact-checker still takes you to the reviewer.

- Selecting a delegate opens its group unless you explicitly closed it. A collapsed group shows the combined status of its members. When sorted by last update, the group's position follows the latest activity in any member.
- Independent chats and all forks have their own rows. A pinned delegate or one in a different project or linked to a different note also keeps its own row. Search and compact history list each match separately.
- Hover a session to see which session started it and which sessions it started.
- **Archive** and **Restore** on the original chat include its grouped delegates, even when you find the chat through Search. Running sessions stay active. Deleting a session never deletes its children.

Claudian stores a delegate's or fork's immediate parent in `origin` in the session's `.meta.json`. Experimental Chat workers also store `orchestratorId`, so workers whose immediate parent was deleted stay with the original chat.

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

## Experimental Chat

In **Experimental Chat**, you work with a main agent called the orchestrator. The orchestrator can delegate work to other sessions called workers. Workers can delegate further. All of these sessions share the chat's task folder and, when applicable, its [project context](projects.md#experimental-chat-in-a-project).

The **Experimental Chat** setting applies to new drafts. Existing sessions and projects stay unchanged. Turning the setting off leaves existing experimental chats, delegation and forks working.

- With the setting on, **New** in the sidebar starts an experimental chat. The feather beside it starts a **Quick Chat**, which is an ordinary session. In a narrow pane, the pencil button offers **New chat** and **Quick Chat**.
- Use `/new` for the default chat or `/quick-chat` for an ordinary session. Both keep the current project. With the setting off, both commands start an ordinary session.
- An experimental chat lists its task folder's files, and the notes that link to them, under **Artifacts**. Its agents show the same list.
- Experimental chats have no linked content. Mention files with `@` instead. In any empty chat composer, including Quick Chat and side chats, Tab inserts the open note as an editable reference. This leaves the chat’s linked content unchanged.
- Use [`delegate`](#starting-a-new-session) to add a worker. Use `new_chat` or `quick_chat` to start a separate conversation, including in the same project.
- Forking an orchestrator or a worker starts a separate Experimental Chat in the same project. The fork inherits the current task folder, if registered, even when you fork from an earlier message. Both chats share the files and `Task.md`. Either orchestrator can switch folders later without changing the other chat’s registration or moving files. Existing forks keep their previous task context.
- Deleting a worker leaves its delegates connected to the orchestrator. Archiving the orchestrator keeps the group intact.
- Deleting the orchestrator makes each worker an independent session. Workers lose their inherited project and can join projects individually. Pins, conversation history and vault files stay in place.

If Claudian temporarily cannot read the orchestrator, workers stay attached. Your unsent message stays in the composer. Try again when the orchestrator is available. Queued messages retry automatically.

Each `claudian_context` call takes an `action` and applies to the caller's chat, even if you switch tabs. An agent can look up live details when it needs them. A brief exchange needs no lookup or folder setup.

`get` returns the vault root as the agent sees it in `vaultPath`, or `null` if there is no local root. The `project` field contains the project’s ID, name and vault-relative memory path, or `null` outside a project. The `folderPath` and `notePath` fields give the registered task folder and its expected `Task.md` path. Both are `null` without a registration. Reading context creates no files.

`newChatDefault` tells the agent whether an independent `new_chat` would start an `orchestrator` or a `quick_chat`. Changing that default leaves the caller’s role intact.

| Action | Who can use it | Result |
|---|---|---|
| `get` | All chats | The caller’s role, session ID, parent ID if present, chat title and live details above. Workers see their orchestrator’s ID and title. Quick Chat has no orchestrator and can only use `get`. |
| `participants` | Orchestrator and workers | Your chat's members in `participants` and other orchestrators sharing the exact task folder in `relatedChats`. Pass an optional folder `path` to look elsewhere. Retry if `incomplete` is true. |
| `artifacts` | Orchestrator and workers | Files in the task folder and its subfolders, files referenced directly by its `Task.md`, and external Markdown notes linking to files inside the folder. Each file appears once. |
| `create_task` | Orchestrator | Creates a new task folder and its `Task.md`, registers the folder, and returns the updated context. Pass a single folder `name` or a user-requested full folder `path`. |
| `set_folder` | Orchestrator | Registers an existing folder using its vault-relative `path`, such as `Japan trip`. Files stay in place. |
| `rename` | Orchestrator | Changes the chat's display `title`. A title you set yourself takes precedence. The folder keeps its name. |

Independent chats, including forks, can share a task folder across projects. For example, `{"action":"participants","path":"Japan trip"}` finds chats using that folder before you register it. Use the folder containing `Task.md`. A lookup checks only that folder and leaves your membership and registration unchanged.

The result includes the exact `folderPath` checked. Omitting `path` uses the registered folder, even if it is temporarily missing from the vault. If neither path is available, `folderPath` is `null` and `relatedChats` is empty. An empty list with a path means no other registered chat was found there. If `incomplete` is true, retry to check for missing results.

Each related chat lists its orchestrator's session ID, title, provider and, when archived, `archived: true`. Its `lastActivityAt` is the latest activity across the orchestrator and its workers. The `running` flag indicates work in progress anywhere in that group on this device. Workers appear by name only in their own chat.

Discovery sends no messages. Agents can read a related session by ID, including archived sessions. Messaging a non-archived peer can start a turn there, so agents use shared files for lasting updates and message peers when work in progress needs coordination.

Brief exchanges need no folder. For ongoing work the orchestrator reuses or creates a task folder and registers it. In **Settings → Claudian → General → Advanced**, turn on **Experimental Chat** to reveal **Task folder location** directly below it. Turning the feature off hides the field and keeps your preference. Enter a visible vault-relative path. The folder can be new. Changing this setting leaves existing tasks and files in place.

The orchestrator sees the configured parent in `taskFolderLocation`. A blank setting uses `Claudian/Tasks`. For a new task, `{"action":"create_task","name":"Japan trip"}` creates any missing parent folders, starts `Japan trip/Task.md` with the task name as its heading and registers the individual task folder. If you ask for a different location, the orchestrator can pass the full vault-relative task folder in `path` instead of `name`. This leaves the setting unchanged.

If the destination exists, creation stops. The agent can inspect the existing folder and join it with `set_folder` or choose another name. If a write fails partway through setup, any files already created stay in place and the previous registration stays active.

Agents are instructed to keep temporary files and intermediate outputs outside the vault, since even files in subfolders appear in Artifacts. Drafts you can review and files needed to continue the work belong in the task folder.

Claudian saves the path in the orchestrator's session metadata and follows folder renames in Obsidian. Writing a `Task.md` note alone doesn't register a folder. If a project already uses that note for memory, choose another folder or change the project's memory path.

Experimental Chat starts without a primary file, even when you have a note open. A file mentioned with `@` supplies context for that request. To keep an external file in Artifacts, you or an agent can link to it directly from the registered folder's `Task.md`. Claudian follows only those direct links.

Open the shared `Task.md` from the checklist icon in the Artifacts heading. You or an agent can choose which files appear first by adding an optional section to that note.

```md
## Artifacts

- [[Japan trip/Itinerary.html|Interactive itinerary]]
- [[Japan trip/Budget.md|Travel budget]]
```

Claudian shows the linked files in order, using the first link's alias when present. The remaining task files, direct references and backlinks follow in the same scrollable list. Without any matching links, the list keeps its usual order. All chats using the folder see the same ordering.

To share a widget across chats, embed it in a note in the task folder. A widget shown only in a reply stays in that chat.

Widgets run automatically in assistant replies and notes, even if you previously turned them off. The sandbox blocks direct access to your vault and restricts network requests, but it cannot fully block WebRTC or DNS lookups.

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
| Create session | A link to the new session, the requested profile or model options and the task. |
| Message session | The recipient, any send time, requested model and reasoning, the delivery mode and the full message. A stop without a message is titled **Stop session**. |
| Read session | The session and the returned turn range. The transcript itself stays with the agent. |
| Chat context | The title and task folder, artifact paths and backlinks, or a participant list with links to other sessions. |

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
| Codex | Sessions that got these tools in Claudian 2.3.65 or earlier, and their forks, keep the tools they started with and may lack newer ones. Start a new session to get the current tools. |
| DeepSeek Harness | |
| Grok Build | |
| OpenCode | Needs OpenCode 2.0.5 or later. OpenCode's own permission rules see each tool with a `claudian_sessions_` prefix, such as `claudian_sessions_claudian_send_message`. |
| Pi | |

- On providers or threads without the read tool, an @ mention still carries the session id, but the agent cannot read the session.
- Calls that Claudian cannot tie to a running chat session are rejected with "Session tools are only available in Claudian main chat sessions with the default tool policy." For example, a Codex subagent or a session on a shared OpenCode or DeepSeek Harness process may see the tools listed without being bound to a Claudian chat; its calls fail.
- A side chat captures the parent’s full instructions and role when it starts. It uses the parent’s session tools. If an orchestrator’s side chat switches task folders, it changes the registration for the parent and its workers. A worker’s side chat cannot change the registration.
- The parent is the side chat’s `self` entry and the sender of its messages, so a side chat can message its own parent only at a set time. A side chat on an unsent draft has no session tools.
- Antigravity, Codex, OpenCode, DeepSeek Harness and Grok Build sessions reach the tools through a listener that accepts connections from 127.0.0.1 only.
