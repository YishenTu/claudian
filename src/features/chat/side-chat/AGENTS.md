# Side chat constraints

- The child owns its execution, rendering and settings in memory. Keep it out of Claudian's conversation persistence and view-scoped tab state. Freeze its Main Agent prompt, including project text, at start. Bind session tools as the parent conversation and release that binding with the child.
- Seed the child with returned fork state alone. The parent's established provider session id would bypass the fork. Use a persistent native fork when the provider lacks ephemeral forks. Never idle-release the child. After provider replacement a persistent child can resume its own binding, but an ephemeral child ends and requires a new side chat.
- The parent session retains its child, including completed transcript and captured fork source, until explicitly closed or plugin shutdown. Parent transcript eviction and presentation detachment cannot dispose the child.
- A child can stay open before its first question. Its source is captured when it opens and never refreshed, but the native fork is created on the first send, as for an unsent Fork tab. Do not treat an open child as having a native session.
