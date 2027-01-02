# Style constraints

- Root `styles.css` is generated. Register modules in `index.css`; source edits outside that inclusion set must not silently disappear from builds.
- Scope Obsidian overrides under Claudian containers. Shared selectors must not encode provider behavior; use explicit provider classes/attributes.
- Claudian classes use the `.claudian-` prefix with block/element/modifier names. Host selectors and generic state classes are exceptions.
- Obsidian can restore native button/input chrome on hover, focus, active, or disabled states. Apply control resets across those states while retaining visible keyboard focus; filled button surfaces need an explicit modifier.
- Icon buttons and secondary actions use `--text-muted` at rest and `--text-normal` on hover and keyboard focus. Keep their background transparent and their padding and hit area stable. Primary actions, selected states, and list or menu rows may retain their fills.
- Embedded inputs stay transparent/borderless in every state; their wrapper owns surface/focus treatment. Textarea resizing needs an explicit bounded modifier.
- Persistent session-manager styles stay under its dedicated containers; shared history item primitives must not impose persistent-sidebar sizing or actions on the compact menu.
- In the persistent sidebar, Pinned, Projects and the session list scroll independently. Projects and sessions share the remaining height by content, without a fixed split. Preserve `min-height: 0` through flex ancestors so bounded lists and sticky headers do not clip.
- Surfaces that cover other content (overlays, popovers, menus) need an opaque base under theme colors: translucent themes can make `--background-primary` transparent, and jsdom cannot detect it.
- Do not use `:has()`: the Obsidian CSS lint flags it for broad selector invalidation. State that depends on descendants belongs to the owning component, which toggles a class on the ancestor.
- Take motion, surface radius, shadow and row radius from the `--claudian-*` tokens in `base/variables.css`. Reduced motion zeroes the durations there. Menus docked to the composer have a border and no shadow. Animate entrances only, with opacity and `translate`; continuous indicators animate only properties the compositor handles.
- Transcript DOM moves between hosts, which replays CSS animations. Play its entrances once through `playEntrance`, and never on an element whose position `TranscriptFollow` measures.
