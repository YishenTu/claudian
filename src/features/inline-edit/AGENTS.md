# Inline Edit constraints

- One edit may be pending or visible across the plugin. A second invocation closes it. After cancellation, editor destruction or unload, late initialization and provider replies cannot remount it.
- Only an edit with neither a proposal nor a live conversation may follow a changed selection. Reject a changed source document before submission, preview or application. The original selection or cursor mode determines replacement or insertion regardless of the model's response wrapper.
- Keep the provider fixed during a live conversation. Let `InlineEditService` decide whether a retry needs editor context. A text answer or failed follow-up keeps the proposal pending. Only a new proposal replaces it.
- Handle review keys before CodeMirror edits the note or Obsidian consumes Escape. While a follow-up runs, Enter cannot accept the pending proposal or edit the note. Escape that closes a suggestion menu must not also reject the edit.
