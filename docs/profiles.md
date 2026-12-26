# Profiles

A profile is a named chat setup: a model, an effort level, a permission mode and an optional prompt. Pick one to set up a new chat in one step, or name one in a prompt and have the agent start a session with it, for example `use @reviewer to check @note.md`.

## Creating a profile

Open **Settings → Claudian → Profiles** and click `+`. The same tab edits, duplicates and deletes profiles. Drag a card to reorder it, or focus it and use the arrow keys. The model picker, the `@` list and the agents' tools follow that order. You can save the current setup only in a new chat, before sending the first message. Once you have at least one profile, open **Profile** in the model picker and click `+`.

| Field | Notes |
|---|---|
| Name | Required. Two profiles cannot share a name, ignoring case. |
| Description | Tells you and the agents what the profile is for. Agents see it when they choose a profile. |
| Model | Any available model from your enabled providers. |
| Effort | Shown when the model has effort levels. |
| Permission mode | Shown when the provider has permission modes. |
| Prompt | Extra instructions for chats that use the profile. Leave it empty to switch only the settings above. Agents choosing a profile never see it. |

Profiles are stored one per file in `.claudian/profiles/<id>.json`. Claudian reads them when it starts, so profiles synced from another device appear after a reload.

## Using a profile in a chat

In a new chat, open the model picker, choose the **Profile** row and pick a profile. The chat switches to its model, effort and permission mode, changing provider if needed. Your saved defaults stay as they are, and new chats always start without a profile.

- As in any chat, changing effort or permission mode updates the provider's saved defaults. Choosing a model manually sets the provider and model for future chats. The profile stays selected and its prompt still applies.
- **None** turns off the profile's prompt only. The model, effort and permission mode stay as they are.
- The profile is fixed once you send the first message. The model picker and the session's hover panel in the session list then show its name.
- A profile whose provider is disabled or whose model is unavailable stays in the list with the reason, but cannot be picked.

## The profile's prompt

The prompt is added to the system prompt after your Custom Instructions and before any [project](projects.md) instructions.

- Editing the prompt applies to chats that use the profile from their next turn. Editing the model, effort or permission mode affects only chats you start later.
- Deleting a profile removes its prompt from the chats that used it. They keep their model, effort and permission mode.
- A fork keeps the profile. A side chat uses its parent's prompt as it was when the side chat started.

## Starting a session with a profile

Type `@` in the composer and pick a profile, then say what it should do. The agent receives the profile's name and description and can start a new session with it. The current chat keeps its own setup. You can also ask by name without a mention; the agent can look up your profiles.

- The new session uses the profile's model, effort, permission mode and prompt. It does not see the current conversation, so the agent has to include what the session needs in its task.
- The result stays in the new session. If you want it back in the current chat, ask for a reply in the task or ask the agent to read the new session later with `claudian_read_session`.
- **Approvals:** if the profile skips approvals, the new session does too, even when the chat that starts it asks for them.
- An unknown or unavailable profile is rejected before a session is created, and the agent is told which profiles it can use. The same happens when two profiles share a name, which can occur after syncing between devices; rename one of them.

See [Cross-session messaging](cross-session-messaging.md) for the tools agents use and the providers that support them. Other Obsidian plugins can list profiles and start sessions with them through the [Plugin API](plugin-api.md).
