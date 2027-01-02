# Profiles

A profile is a named chat setup: a model, an effort level, a permission mode and an optional prompt. Pick one to set up a new chat in one step, or name one in a prompt and have the agent start a session with it, for example `use @reviewer to check @note.md`.

## Creating a profile

Open **Settings → Profiles** and click **Add profile**. The same tab edits, duplicates and deletes profiles. You can also open these settings from the model picker.

| Field | Notes |
|---|---|
| Name | Required. Two profiles cannot share a name, ignoring case. |
| Description | Describe when an agent should choose this profile for a delegated task. Leave it blank to exclude it from automatic matching. You can still use it by name or as a default. |
| Model | Any available model from your enabled providers. |
| Effort | Shown when the model has effort levels. |
| Permission mode | Shown when the provider has permission modes. |
| Prompt | Extra instructions for chats that use the profile. Leave it empty to switch only the settings above. Agents choosing a profile never see it. |

Profiles are stored one per file in `.claudian/profiles/<id>.json`. Claudian reads them when it starts, so profiles synced from another device appear after a reload.

## Using a profile in a chat

The model button shows the model and effort. Open it to see the selected profile or choose another one before the first message. Choosing a profile applies its model, effort and permission mode, changing provider if needed. Claudian initially uses the first profile in your saved order for new chats and Quick Chats. If you have none, it creates an editable **Default** from your previous new-chat settings. Reordering profiles later leaves this choice alone.

In **Settings → Profiles**, choose **New chats** to set the starting profile for new chats and Quick Chats. **Delegation fallback** applies when no profile is requested or matched. Choose **Same as new chats** to follow future changes to the new-chat profile, or select a specific profile to keep delegation independent.

Deleting the fallback restores the link to the new-chat preference. Deleting the new-chat profile selects the first remaining profile. Deleting the last one creates a fresh Default when a model is available.

- Changing model, effort or permission mode in the composer affects this chat alone, including when you reopen it. The profile stays selected and its prompt still applies. Edit saved profiles in Settings.
- Click the model name below the effort level or the chevron on the left to open the model list. **Reset** restores the profile’s model and effort and keeps this provider’s permission mode. Once you’ve sent a message, switching providers requires a new chat.
- The profile is fixed once you send the first message. The model picker and the session's hover panel in the session list then show its name.
- A profile whose provider is disabled or whose model is unavailable stays in the list with the reason, but cannot be picked.

## The profile's prompt

The prompt is added to the system prompt after your Custom Instructions and before any [project](projects.md) instructions.

- Editing the prompt applies to chats that use the profile from their next turn. Editing the model, effort or permission mode affects only chats you start later.
- Deleting a profile removes its prompt from the chats that used it. They keep their model, effort and permission mode.
- A fork keeps the profile. A side chat uses its parent's prompt as it was when the side chat started.

## Starting a session with a profile

Type `@` in the composer and pick a profile, then say what it should do. The agent receives the profile's name and description and can start a new session with it. The current chat keeps its own setup. You can also ask by name without a mention; the agent can look up your profiles.

- The new session uses the profile's setup. An explicit model or effort request adjusts that session and keeps the profile prompt. It does not see the current conversation, so the agent has to include what the session needs in its task.
- The result stays in the new session. If you want it back in the current chat, ask for a reply in the task or ask the agent to read the new session later with `claudian_read_session`.
- **Approvals:** if the profile skips approvals, the new session does too, even when the chat that starts it asks for them.
- An unknown or unavailable profile is rejected before a session is created, and the agent is told which profiles it can use. The same happens when two profiles share a name, which can occur after syncing between devices; rename one of them.

See [Cross-session messaging](cross-session-messaging.md) for the tools agents use and the providers that support them. Other Obsidian plugins can list profiles and start sessions with them through the [Plugin API](plugin-api.md).
