# Zen mode constraints

- Zen mode relocates the active runtime's existing transcript and composer through the view's placement owner. Never build a second view, composer, renderer or cloned transcript. Restore moved nodes before removing their host. Showing, hiding or disclosure cannot create conversations, switch tabs, send, cancel or change the destination.
- Follow the most recently focused note's window, including pop-outs. Obsidian can keep a closing pop-out connected during teardown, so return the nodes to the main window on close even if they still appear connected.
