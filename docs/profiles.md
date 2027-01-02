# Profiles

A profile is a named chat setup: a model, an effort level, a permission mode and an optional prompt. Pick one to set up a new chat in one step, or name one in a prompt and have the agent start a session with it, for example `use @reviewer to check @note.md`.

## Creating a profile

Open **Settings → Profiles** and click **Add profile**. The same tab edits, duplicates and deletes profiles. You can also open these settings from the model picker.

| Field | Notes |
|---|---|
| Name | Required. Two profiles cannot share a name, ignoring case. |
| Description | Describe when an agent should choose this profile for delegated work. A blank description keeps it in the lookup results but tells agents to skip it for automatic matching. You can still use it by name or as a default. |
| Model | Any available model from your enabled providers. |
| Effort | Shown when the model has effort levels. |
| Permission mode | Shown when the provider has permission modes. |
| Prompt | Extra instructions for chats that use the profile. Leave it empty to switch only the settings above. The profile lookup omits this text. |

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

Claudian adds the active profile’s prompt after your Custom Instructions and before any [project](projects.md) instructions. An empty prompt adds no profile section. The system prompt contains no profile catalog.

- Editing the prompt applies to chats that use the profile from their next turn. Editing the model, effort or permission mode affects only chats you start later.
- Deleting a profile removes its prompt from the chats that used it. They keep their model, effort and permission mode.
- A fork keeps the profile. A side chat uses its parent's prompt as it was when the side chat started.

## Starting a session with a profile

In Quick Chat and Experimental Chat, agents use `claudian_list_profiles` to look up profiles on demand. When delegating, they follow your explicit profile or model choice. Otherwise, they use descriptions to choose the most specific available match. If none fits, Claudian uses your **Delegation fallback**.

To choose a profile yourself, type `@` in the composer, pick a profile and describe the task. Claudian includes its name and description with your message. You can also ask by name. The current chat keeps its own setup.

- The new session uses the profile's setup. A model or effort override keeps the profile’s instructions. If you specify only a model for a delegate, the override applies to the fallback profile. The agent includes the context the new session needs in its assignment.
- The result stays in the new session. If you want it back in the current chat, ask for a reply in the task or ask the agent to read the new session later with `claudian_read_session`.
- A delegate uses its own permission mode, even if the parent chat requires approval. Switching providers uses the new provider’s permission default.
- An unknown or ambiguous profile name prevents creation. If two profiles share a name after syncing, rename one of them. If a profile’s saved model is unavailable, you can request an available replacement model.

See [Cross-session messaging](cross-session-messaging.md) for the tools agents use and the providers that support them. Other Obsidian plugins can list profiles and start sessions with them through the [Plugin API](plugin-api.md).
