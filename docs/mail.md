# Mail

Open **Mail & Schedule** in the sidebar, or select the envelope above the composer in a narrow pane. In Zen mode, the envelope appears before History only while you have unread mail.

- **Mail** opens your Inbox, which collects questions, decisions and results from agents. The number beside Mail & Schedule in the sidebar counts unread threads.
- **Sent** and **Archived** are in the **Mail** menu. The arrow beside **Mail** opens this menu even while you’re viewing **Schedule**. Sent shows one entry per thread, ordered by your latest message. Select **Load more** to see older letters. You can follow up before the agent replies.
- **Schedule** lists your letters and the tasks agents manage by the day they run next on this device. Paused schedules appear last.

## Choose what to send

| If you want to… | Start here | Who can manage the schedule? |
|---|---|---|
| Start a conversation or send instructions to a chat, now, later or repeatedly | [Write a letter](#write-a-letter) | You |
| Continue an exchange or ask another chat for a second opinion | [Reply or forward](#reply-and-forward) | You |
| Have agents set up a task and manage it later | [Ask an agent](#ask-an-agent-to-schedule-a-task) | You and agents with access to the schedule tool |

**Private letters stay out of the schedule tool.** The recipient can still read the message when it arrives.

## Write a letter

Select **New mail** on the sidebar’s **New** row. In a narrow pane, open the envelope and select **New** beside the Mail and Schedule tabs. **New scheduled task** at the top of **Schedule** starts a fresh draft for tomorrow morning.

Both entry points reopen the same unfinished draft and keep its delivery time. If it says **Now**, sending delivers it immediately, even when you reopened it from **Schedule**. Choose **Later** to set a delivery time.

Pick an existing chat or start a new one. The session title, project and task folder help distinguish chats with similar names. For a new chat, you can choose a [project](projects.md) and a [profile](profiles.md), then adjust model, effort and permission mode for that letter. With Experimental Chat enabled, you can also choose a task folder.

Forwarding to a new chat offers the same profile picker as writing a new letter. Switching to Reply and back keeps your forwarding choices. If the profile’s model, effort or permissions change while you write, Mail shows the updated settings and asks you to review them before sending immediately. Replies and forwards to an existing chat use that chat’s settings.

Scheduling a new chat saves the profile by ID and any explicit overrides. **Reset** removes the model and effort overrides so future runs follow the profile again. Changing your new-chat preference leaves existing schedules alone. Deleting a profile on this device pauses repeating starts that use it. Schedules continuing existing chats keep running. A profile uses its current settings when the chat starts, even if you renamed it. A permission mode that requires approval can leave unattended work waiting for you.

Enter a subject and message. The agent receives both. Select **Send** for immediate delivery, or click **Now** or the stamp to [choose a delivery time](#delivery-times). The stamp shows the time of day. A postmark shows when a letter was sent or received.

## Read your inbox

Agents usually answer in chat. Experimental Chat encourages them to send important questions, decisions and results to your inbox. Quick Chat has the same tool without that guidance. You can ask for an inbox message in either mode or in a scheduled letter.

> Compare the hotels near Kyoto Station. Send me the shortlist in my inbox when you need me to choose. Link to the itinerary.

Opening the list leaves messages unread. Select a thread to open it in a popup and mark it read. A divider separates the latest message from earlier ones. Scroll up to read them.

Use the ring in the popup header to mark the thread unread again. Open the menu on Inbox and select **Archived** to find archived threads. Archiving a thread leaves its chat unchanged. An agent’s follow-up brings the thread back from the archive and marks it unread. Each unread thread counts once.

Permission requests and interactive questions still use the chat controls.

## Reply and forward

**Reply** continues the thread with the original chat. **Forward** starts a separate thread with another chat. You can search by session title, project or task folder, or choose a new chat. With Experimental Chat enabled, you can also start a Quick Chat.

For example, reply to the trip planner with “Choose Granvia and update the itinerary.” To get a second opinion, forward the exchange to the budget chat with “Can we still afford the rail pass?” The original thread links to the budget chat. The forward appears in Sent and reaches your Inbox when the recipient sends you an inbox message.

Both actions deliver your instructions as a regular user message. In chat, expand the subject below your message to read the quoted thread through the selected message, including earlier replies and artifact links. It excludes the underlying chat transcript. The agent answers in its chat and decides whether to follow up in Mail.

- Use the controls under an earlier message to change where the quote ends. Select the message count below your draft to preview the quote. Quotes exclude messages still queued or marked **Not delivered**. You can only forward through a delivered message. An immediate forward includes only the messages in its preview, even if another reply finishes sending while you write.
- Drafts stay in the current view while you switch threads. **Send and archive** archives the original thread once the destination accepts your message. A new agent message that arrives during sending keeps the thread in Inbox.
- A scheduled reply or forward keeps the endpoint you chose, even if a new message arrives. Only messages delivered by send time are included. Select **Include latest** to extend it. The thread stays open for immediate replies. Choose **Edit scheduled reply** to change the pending one.
- If the original chat was deleted, you can still read the thread and forward it elsewhere. Reply is unavailable.

## Ask an agent to schedule a task

An agent can schedule work for you and change it later.

> Every weekday at 9, summarize yesterday’s notes. Send me an inbox message if anything needs a decision.

The task appears in **Schedule**. You can open and edit it like a letter, but agents still manage it. Agents with the schedule tool can view, change and delete **all of these tasks** on this device without asking for approval. Only the prompt goes to the chat, as if you had typed it yourself. The title identifies the task in the list and notices, and the task leaves no thread in Sent. The agent that sets it up receives no automatic report when it runs.

An agent can also [send itself or another session a message later](cross-session-messaging.md#sending-at-a-set-time), for example while waiting for notes to sync. Those messages stay out of **Schedule**.

## Delivery times

| Choice | Behavior |
|---|---|
| **Now** | Send a letter, reply or forward immediately. |
| **Later** | Choose a date and time for a single delivery. |
| **Interval** | Repeat a new letter or task every few minutes or hours, day and night, starting at the selected time. Click the unit to switch between minutes and hours. |
| **Daily** | Repeat a new letter or task at the same time on the selected weekdays. Deselect days to run only on Mondays or on weekdays, for example. |

Replies and forwards can be scheduled for a single delivery. For repeating letters and tasks, choosing an existing chat continues that conversation each time. Choosing a new chat starts a separate chat on every run. Each delivery of a repeating letter gets its own Mail thread. If you rename a task folder or move it within the vault while Claudian is running, scheduled letters follow it.

After changing time zones, the next daily run may still follow the old time zone. Later runs follow the new local time. Interval schedules keep the same spacing.

### Manage a schedule

Open an item in **Schedule** to edit it. Tasks agents can read and edit use a display-only title. Private letters send their subject along with the message. **Save** replaces the actions below once you change something. If the schedule changes while you edit, Claudian keeps your draft open and asks you to review the changes before saving. A repeat symbol identifies a series. From a sent letter, **View series** opens its schedule. **Last sent** returns to the latest delivery.

- **Send now** sends a one-time item early. For a series it adds an extra delivery and keeps the schedule. Manually sending a letter restores an archived chat. Automatic repeats skip archived chats.
- **Pause** stops a series until you select **Resume**.
- **Delete** cancels a one-time item or ends the whole series.

### If delivery is delayed or skipped

Obsidian must be open on the device that scheduled the work. Claudian can deliver up to 10 minutes late, for example after a restart. A repeating schedule tries again at its next run.

| Situation | Single delivery | Repeating delivery |
|---|---|---|
| Obsidian was closed or the computer slept past the grace period | Removed with a notice | Run skipped silently |
| The chat is busy | Queued until the chat can take another turn | Skipped if a letter from the same series is already waiting. An agent’s task skips a run if its prompt is already waiting. Otherwise queued |
| The chat is archived | A letter, reply or forward restores the chat and its project if needed. An agent’s task fails with a notice. | Run skipped with a notice |
| The chat was deleted or the required profile, model or project is unavailable | Removed with a notice | Run skipped with a notice |

Sent records a letter when the destination accepts it. **Not delivered** means the message was discarded before reaching the agent, for example when you stopped the chat. See [how messages are delivered](cross-session-messaging.md#how-messages-are-delivered).

## Agent tools

### The inbox tool

Quick Chat, Experimental Chat, workers and scheduled sessions can use `claudian_inbox` when session tools are enabled. The `action` field is required.

| Action | Arguments | Result |
|---|---|---|
| `send` | Provide `text`. For a new thread, add an optional `subject` or use the session title. For a follow-up, provide `threadId` and omit `subject`. | `threadId` and `messageId` |
| `list` | None besides `action` | This session’s threads, newest activity first, with IDs, subjects, message counts, latest authors, previews and timestamps |
| `read` | `threadId` | Messages in chronological order, plus any forwarded snapshot in `quotedHistory` |

After losing context, an agent can find its earlier exchange with you and continue the same thread. Messages waiting in the delivery queue or marked **Not delivered** stay out of the agent’s thread history. The tool includes archived correspondence but keeps your read and archive status private. Listing and reading leave both unchanged.

The tool only accesses the calling session’s threads on this device. Sharing a project or task folder gives another chat no additional inbox access. Forwarding gives the recipient a copy through the selected message. Later replies in the original thread stay there.

Replies and forwards also appear in chat history as ordinary user messages, so the usual [session history access](cross-session-messaging.md) applies. For work shared across chats, agents should record lasting decisions in `Task.md` and update the affected artifacts.

### The schedule tool

`claudian_schedule` takes an `action`. It manages the tasks agents schedule on this device. Private mail and messages between agents are excluded, even if the caller knows their IDs.

- `list` returns each task’s `taskId`, title, prompt, state, next run in UTC, repeat rule and recipient settings.
- `create` requires `title`, `text` and `at`. Without a `sessionId`, each run starts a new session.
- `update` takes a `taskId` and the fields to change. It returns the updated task.
- `pause` and `resume` take the `taskId` of a repeating task.
- `delete` takes the `taskId` of a one-time or repeating task.

For example, `{"action":"create","title":"Weekly review","text":"Summarize the week","at":"2030-02-04T09:00","repeatDays":"mon"}` schedules a review for Monday mornings.

| Field | Meaning |
|---|---|
| `at` | A future date and time such as `2030-01-31T09:00`, in local time unless it has an offset. A task that repeats on weekdays keeps its local time of day, to the minute, and does not run before that day. One that repeats at an interval runs next at this time. |
| `repeatDays` | Weekdays such as `mon,wed,fri`. `none` makes a repeating task run once. |
| `repeatMinutes` | A whole number from 1 to 525600, counted from `at`. For example, `120` repeats every two hours. Use either `repeatMinutes` or `repeatDays`. Setting one replaces the other. |
| `sessionId` | The session to continue, which can be the agent's own. A new task without it starts a new session for every run. |
| `profile`, `provider`, `model`, `reasoning` and `permissionMode` | What a new session starts with. Without a choice, a new task uses your defaults. |
| `projectId` | The project a new session joins, or `none`. A new task defaults to the agent's own project. |

- Changing any option for a new session on a task that continues a session makes it start new sessions instead.
- Repeating the same profile name keeps the task’s overrides. Choosing a different profile starts from that profile’s settings.
- Changing the model, effort or permission mode applies to this task alone. The profile’s prompt still applies.
- Changing the provider uses your default effort and permission mode for that provider, unless the agent chooses them. Permission overrides stay with their original provider. If the profile changes providers and a saved permission override no longer applies, the run is skipped.

The session, profile, model options and project are checked when the task is saved. The agent can choose any permission mode the provider offers, including one that skips approvals.

In the chat, **List tasks** shows the task titles with their next run, or **Paused**. **Schedule task**, **Update task** and **Delete task** show the task as it is afterwards.

The schedule tool is available wherever the [cross-session tools](cross-session-messaging.md#availability) are.

## Storage

Each installation reads its own threads and runs its own schedules. Vault sync and backups may still copy these files.

| Vault path | Contents |
|---|---|
| `.claudian/inbox/<device>/<thread-id>.json` | One file per Mail thread |
| `.claudian/mailbox/<device>.json` | Queued messages, one-time deliveries and the next run of each active series |
| `.claudian/schedules/<device>.json` | Repeating schedules, including paused ones |
