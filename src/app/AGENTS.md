# Application constraints

- Cached conversations are projections, not independent mutation authority. Route user-facing changes through `ConversationService` and provider snapshot writes through the repository's execution-persistence API; retain binding/generation fences across hydration, deletion, provider handoff, and snapshot writes.
- Historical model recovery is best-effort and must never overwrite a newer selection. Persist recovered or fallback models before exposing them. Safe model-less shells may remain readable during deferred adoption.
- Linked content is creation-only conversation identity. Ordinary patches, saves, forks after creation, and deletion cannot replace or clear it. Only explicit Vault-rename reconciliation rewrites it, including folder descendants; deletion preserves identity for Missing content.
- Never await feature callbacks inside a conversation's persistence queue. Sessions save and release history through that queue. Run deletion cleanup after durable removal leaves the queue and join retries to cleanup in flight.
- If removal fails, restore the record with intervening commits and replay the latest unpersisted snapshot only for the same still-live binding. A late save or snapshot must never recreate successfully deleted metadata.
- Unscoped metadata stays writable until explicit assignment. Never auto-assign or copy between live authorities. Revalidate a startup scan before adoption. A device record synced during the scan supersedes an untouched unscoped shell, never a rebound record.
- Do not add input copies or permanent assignment/deletion sidecars, except messages waiting in the mailbox, which are saved until handoff; rare stale sync conflicts are an accepted tradeoff of native-history ownership.
- Serialize settings mutations through `SettingsCoordinator`. Keep edits private until persistence succeeds. A failed write leaves committed memory unchanged. A publication failure after commit must not roll back the change.
- Profile preferences reference saved IDs. Initialize them once and reassign only on explicit deletion. A missing synced profile can return.
- Synced or older projects can share a memory file. Copy a shared file when one project changes paths. If saving that project fails, keep the original and try to remove only the new copy. Deleting a project keeps its member conversations and any shared memory file.
