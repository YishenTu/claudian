# Projects

A project groups sessions that work toward one goal. Every session in a project shares the project's instructions and a memory file that the agents keep current, and the agents can find, read and message each other.

A project has a name, an optional icon and color, instructions and a memory file. Sessions on any provider can be members, and a session belongs to at most one project.

## What members get

Each member receives the project’s instructions on its next turn. Quick Chat also gets the project’s name, ID and memory path in its prompt. Experimental Chat agents look up those details through [`claudian_context`](cross-session-messaging.md#experimental-chat) when the work needs them.

A side chat captures its parent’s instructions when it starts. Its context tool reads the parent’s current project and task folder.

## The memory file

The memory file is an ordinary Markdown note in your vault, shared by every member. A new project's file starts from a template with Goal, Requirements, Decisions, State, Open questions and Dead ends sections.

In ordinary project chats, agents are told to:

- read the file first, use it to guide their work, and treat your latest instructions as authoritative;
- keep the goal, scope, constraints, acceptance criteria and open questions current, separating explicit requirements from assumptions;
- record decisions with their reasons, mark superseded ones instead of deleting them, keep the State and Dead ends sections current;
- update it only when something durable changes (a requirement, a decision, a milestone, a dead end, or a handoff), and leave it alone otherwise;
- re-read it right before editing and make targeted edits, since other sessions edit it too;
- not mention it in replies unless you ask about it.

### Experimental Chat in a project

You can start an experimental chat in a project or move it into one later. The orchestrator and its workers share the project's instructions and memory. Independent chats can [share a task folder](cross-session-messaging.md#experimental-chat) even across projects. Each chat keeps its own project context.

Project memory tracks goals, decisions, constraints, progress and open questions for the whole project. All chats using a task folder share its `Task.md` for work specific to that task. If an update matters to both, agents record it once in project memory and link to that entry from `Task.md` when useful.

When a fork explores an alternative, agents keep its decisions and progress in a named section or a linked note. Choosing a direction in a fork leaves the original plan intact unless you explicitly replace it.

A registered task folder reserves its `Task.md` path, even before the note exists. A project can keep its memory in the same folder under a different name, such as `Memory.md`. This also applies to archived projects and chats. If a project and a chat try to claim the same path at once, the first successful change keeps it.

If a folder rename or synced session puts `Task.md` at an existing project memory path, Claudian clears the folder registration and shows the path. It leaves all files in place. The project still treats any file at that path as its memory and can move it to the trash when deleted. Choose another task folder or change the project's memory path before registering the folder again.

Moving the orchestrator or any worker to another project moves the whole group. New instructions apply on the next turn. Pinning still applies to individual sessions. Joining, switching or leaving a project leaves the task folder and both notes in place. Claudian does not copy or merge their contents.

Deleting the orchestrator ends the workers' inherited membership. You can move the remaining chats into a project individually or together. See [Experimental Chat](cross-session-messaging.md#experimental-chat) for how forks and deletion affect the group.

### Editing the memory

Choose **Open project memory** from a project's menu, or **Open** next to the memory file in the project editor. The window shows the memory rendered as Markdown; switch to **Edit** to change it. Clicking a rendered heading opens the editor at that heading.

- The window follows the file while agents change it. Unsaved edits are never replaced: when the file changes under them, you choose **Keep my edits** or reload.
- Saving checks that the file hasn't changed since you loaded it. If it has, choose **Reload** to discard your edits or **Overwrite** to keep them.
- If the file is missing, **Recreate from template** creates it again. An existing file at that path is never replaced.

You can also edit the file directly in Obsidian or any editor.

## Working with other sessions

Members are told to use the [cross-session tools](cross-session-messaging.md) within their project:

- `claudian_list_destinations` with the project's `projectId` lists its non-archived sessions.
- `claudian_read_session` reads a member. To hand off, delegate or coordinate work, an agent starts a session with `claudian_create_session` or messages an existing one with `claudian_send_message`. Messages must be self-contained, since the recipient cannot see the sender's conversation.
- [`claudian_create_session`](cross-session-messaging.md#starting-a-new-session) inherits the caller's project by default. Use `delegate` for the current work. Use `new_chat` or `quick_chat` for independent work in this project or pass a different `projectId`. A worker always shares the orchestrator's project. `claudian_list_destinations` with `includeProjects: true` lists available projects.

Codex sessions that got these tools in an earlier version may be unable to list projects or choose one for a new session. See [Availability](cross-session-messaging.md#availability).

## Creating a project

Create a project with the `+` in the session list's **Projects** header, or with **New project…** when moving sessions to a project.

| Field | Notes |
|---|---|
| Name | Shown in the session list and in member sessions. Required. |
| Icon | Click the icon before the name to pick one of Obsidian's icons; search narrows the list. Shown on the project's header in the session list and beside the project's name in its sessions. Without one, the project shows a folder that opens with its group; a chosen icon stays the same and dims while its group is collapsed. |
| Color | One of the theme's eight colors, a neutral gray, or none. A colored project shows as a tinted, bordered card in the sidebar session list, holding its sessions while expanded, and its icon takes the color in the session list, the compact session menu and its sessions. Colors follow the active theme. A new project has no color. |
| Instructions | Added to every member's system prompt from its next turn. No length limit. |
| Memory file | Vault path of the memory file. Defaults to `.claudian/projects/<project-name>/MEMORY.md`, based on the name; a missing `.md` extension is added. The path must be inside the vault and must not already be used by a file or another project. |

Project records are stored one per project in `.claudian/projects/<id>.json`.

## Adding sessions

- **New sessions:** starting a new session keeps the current session's project, whether from the sidebar or composer New, `/new`, `/quick-chat`, or the tab bar `+`. With Experimental Chat enabled, click **+** on a project in the sidebar or History to choose **New chat** or **Quick Chat**.
- **Task folders and linked notes** appear within each project and under Sessions for chats outside projects. Click **+** on a task folder to start a fresh chat with that folder’s artifacts and shared `Task.md`. The new chat has an empty transcript. Click **+** on a linked note to start a Quick Chat linked to that note. Both keep the project you started from. To archive all of a task's or note's sessions, right-click its header and choose **Archive all sessions**; running sessions stay active. Once no active session is left in a task, an unsent chat started there no longer uses its folder. Choose **In one list** from the Sessions menu to hide these groups.
- **Project button:** a single-pane session names its project, or **No project**, below the composer. The task folder sits beside the project, with **Artifacts** on the right when files are available. **Show chat title** controls whether a started chat shows its title above the messages. Click it to choose another project, before or after the first message. In the dual-pane layout, the button sits above the composer until the first message. After that, use the session list to move the chat.
- **Moving sessions:** a session's menu, or the menu for a multi-selection, offers **Move to project…** and **Remove from project**. You can also drag sessions onto a project, back to the session list to leave the project, or onto Pinned to pin them while keeping their project.
- **Forks** join the source session's project.

## Managing projects

Each project in the **Projects** section has a collapse toggle, a New button and a menu:

| Action | Effect |
|---|---|
| Pin project / Unpin project | Moves the project, with all its members, into Pinned. |
| Edit project | Opens the editor for the name, instructions and memory file. |
| Open project memory | Opens the memory window. |
| Archive project | Archives the project and its member sessions. Disabled while any member is running. |
| Delete project | Deletes the project after confirmation. See below. |

After a successful archive, the project and its sessions appear in the archive
view instead of the active list. There, the project's menu offers **Restore
project** and **Delete project**. Choose **Restore project** to restore the project
and its archived sessions. If a member cannot be archived, the project stays
active.

The archive groups sessions the way the active list does. An active project with
archived sessions is listed there too, with **Restore all sessions** and **Delete
all sessions**, which affect only its archived sessions.

Drag a project row up or down in the sidebar to reorder projects. Pinned projects stay above the others, and each group reorders on its own. New projects appear at the top until you move them. In single-pane mode, the history drop-up shows the same Projects section and actions in the same order.

### Moving the memory file

Changing the memory file path in the editor moves the file to the new path.

- The new path must not already hold a file or belong to another project.
- If the file is missing, the project is only repointed to the new path.
- If another project still uses the same file, which can happen with records from an earlier version or another synced device, the file is copied to the new path instead of moved. The other project keeps the original, and the two files are edited independently from then on.
- If saving the project fails, Claudian tries to undo the move, or removes the new copy.

### Deleting a project

Deleting a project removes its record and moves its memory file to the system trash, or to the vault's `.trash` folder when the system trash is unavailable. An empty project folder inside `.claudian/projects/` is removed too. If another project still uses the same memory file, the file is kept.

The project's sessions are kept and leave the project.
