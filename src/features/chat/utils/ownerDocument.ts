/** Document event for an inline chat scale change, which does not fire Obsidian's css-change. */
export const CHAT_FONT_SCALE_CHANGE = 'claudian-chat-font-scale-change';

/**
 * Keeps document- and window-level listeners on the document that currently holds `el`.
 * Zen mode and pop-out tabs move chat nodes into other windows, where listeners bound once
 * to the original document never hear the moved nodes' events. `bind` returns its unbind.
 */
export function bindToOwnerDocument(el: HTMLElement, bind: (doc: Document) => () => void): () => void {
  let unbind = bind(el.ownerDocument);
  const stopFollowing = el.onWindowMigrated(win => {
    unbind();
    unbind = bind(win.document);
  });
  return () => {
    stopFollowing();
    unbind();
  };
}
