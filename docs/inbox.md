# Inbox

The inbox collects messages that agents send you about decisions, important changes and results worth revisiting. You can catch up without reading every chat.

In wide mode, choose **Inbox** in the session sidebar. In narrow mode, select the envelope above the composer. A dot means there are unread threads. Opening the list leaves them unread. Select a thread to open it in a popup and mark it read.

Scroll up for earlier messages. The divider marks the latest agent message. Use the dot in the popup header to mark the thread unread again, or the archive button to put it away.

## What arrives

Experimental Chat encourages agents to send important decisions, questions and results to your inbox. Quick Chat has the same tool without that guidance. You can ask for an inbox message in either mode or in a [scheduled task](scheduled-tasks.md).

> Compare the hotels near Kyoto Station. Send me the shortlist in my inbox when you need me to choose. Link to the itinerary.

An agent can send a new message or follow up in the same thread. A follow-up makes the thread unread and brings it back from the archive. The unread count includes each active thread once, even if several messages arrived.

Ordinary replies stay in the chat. Permission requests and interactive questions still use the chat controls.

## Reply and Forward

The reader identifies a chat by its session title, with the project and task folder when available. Check those details when two chats have similar titles.

| Action | Destination | Thread |
|---|---|---|
| Reply | The chat that sent the message | Continues the same thread |
| Forward | An existing chat, a new chat or a new Quick Chat | Starts an independent thread linked to the original |

Start typing to reply. Switch to **Forward** to choose another chat. You can search by session title, project or task folder, or choose a new chat and its project. With Experimental Chat enabled, you can also choose an existing task folder for a new chat or start a Quick Chat.

Use the controls under an earlier message to change where the quote ends. The message count below your draft lets you preview the quote. Drafts stay in this view while you switch threads. **Send and archive** archives the original thread once the destination accepts the message.

Both actions send your instructions as a regular user message. The message includes a collapsed quote of the inbox conversation through the message you selected. Each entry appears once, including your earlier replies and links to artifacts. The quote excludes later messages and the underlying chat transcript.

For example, reply with “Choose Granvia and update the itinerary” to continue with the planner. Forward the same exchange to a budget chat with “Can we still afford the rail pass?” to get a second opinion. The original thread links to the budget chat. A separate inbox thread appears when that chat sends an inbox message.

The receiving agent answers in its chat. It decides whether to send a follow-up to your inbox.

## Delivery

- A busy chat queues your message until it can take another turn.
- Sending to an archived chat automatically restores it and its project if needed.
- If the original chat was deleted, you can still read the thread and forward it elsewhere. Reply is unavailable.

Archiving an inbox thread leaves the chat unchanged. For details about queued messages, see [Cross-session messaging](cross-session-messaging.md).

## Agent tool

Quick Chat, Experimental Chat, workers and scheduled sessions can use `claudian_inbox` when session tools are enabled. The `action` field is required.

| Action | Arguments | Result |
|---|---|---|
| `send` | Provide `text`. For a new thread, add an optional `subject` or use the session title. For a follow-up, provide `threadId` and omit `subject`. | `threadId` and `messageId` |
| `list` | None besides `action` | This session’s threads, newest activity first, with IDs, subjects, message counts, latest authors, previews and timestamps |
| `read` | `threadId` | Messages in chronological order, plus any forwarded snapshot in `quotedHistory` |

After losing context, an agent can find its earlier exchange with you and continue the same thread. The tool includes archived correspondence but keeps your read and archive status private. Listing and reading leave both unchanged.

The tool only accesses the calling session’s threads on this device. Sharing a project or task folder gives another chat no additional inbox access. Forwarding gives the recipient a copy through the selected message. Later replies in the original thread stay there.

Replies and forwards also appear in chat history as ordinary user messages, so the usual [session history access](cross-session-messaging.md) applies. For work shared across chats, agents should record lasting decisions in `Task.md` and update the affected artifacts.

## Storage

Claudian keeps one file per thread at `.claudian/inbox/<device>/<thread-id>.json` in the vault. Each installation reads its own threads. Vault sync and backups may still copy these files.

Inbox history remains after delivery. The separate session mailbox holds messages waiting for delivery.
