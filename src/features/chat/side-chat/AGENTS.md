# Side chat constraints

- A temporary child conversation owns execution, rendering and settings in memory only; it never reaches conversation persistence or view-scoped tab state. Seed it with returned fork state alone, never the parent's established provider session id. Providers own native fork support; one without ephemeral forks runs side chats as persistent native forks. Side chat sessions are never idle-released; lost native context requires a new side chat, never transcript rehydration.
- The parent session retains its child, including completed transcript and captured fork source, until explicitly closed or plugin shutdown. Parent transcript eviction and presentation detachment cannot dispose the child.
