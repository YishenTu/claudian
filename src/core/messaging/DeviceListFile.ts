import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * A JSON list in one vault file that only this device writes and acts on. It is read again each time, so changes made
 * by hand count. Writes reach the disk before they return.
 */
export class DeviceListFile<T extends { readonly id: string }> {
  readonly #file: string | null;

  /** Entries `isEntry` refuses are left out, and gone with the next write. */
  constructor(vaultPath: string | null, filePath: string, private readonly isEntry: (value: unknown) => value is T) {
    this.#file = vaultPath === null ? null : path.join(vaultPath, filePath);
  }

  read(): T[] {
    if (!this.#file) return [];
    let content: string;
    try {
      content = fs.readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    let stored: unknown;
    try { stored = JSON.parse(content); } catch { /* Refused below. */ }
    // Never treated as empty: the next write would erase what is still in it.
    if (!Array.isArray(stored)) throw new Error(`Not a valid JSON list: ${this.#file}`);
    return stored.filter(this.isEntry);
  }

  /** Adds an entry, or replaces the one with its id in its place. */
  save(entry: T): void {
    const entries = this.read();
    const index = entries.findIndex(({ id }) => id === entry.id);
    if (index < 0) entries.push(entry);
    else entries[index] = entry;
    this.#write(entries);
  }

  remove(ids: readonly string[]): void {
    const entries = this.read();
    const kept = entries.filter(({ id }) => !ids.includes(id));
    if (kept.length !== entries.length) this.#write(kept);
  }

  #write(entries: readonly T[]): void {
    if (!this.#file) throw new Error('Saving needs a vault on disk');
    if (!entries.length) {
      fs.rmSync(this.#file, { force: true });
      return;
    }
    const content = `${JSON.stringify(entries, null, 2)}\n`;
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    const temporary = path.join(path.dirname(this.#file), `.claudian-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, content, { flush: true });
      try {
        fs.renameSync(temporary, this.#file);
      } catch {
        // Windows refuses the replacement while a sync client or scanner holds the file; it can still be rewritten.
        fs.writeFileSync(this.#file, content, { flush: true });
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}
