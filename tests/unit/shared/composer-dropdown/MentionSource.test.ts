import { testDate } from '@test/helpers/testClock';
import type { TFile } from 'obsidian';

import { MentionSource } from '@/shared/composer-dropdown/MentionSource';

function file(path: string, mtime = 1): TFile {
  const name = path.split('/').pop() ?? path;
  return {
    basename: name.replace(/\.[^.]+$/, ''),
    extension: name.includes('.') ? name.split('.').pop() : '',
    name,
    path,
    stat: { ctime: mtime, mtime, size: 10 },
  } as TFile;
}

function source(
  overrides: Record<string, unknown> = {},
  options: ConstructorParameters<typeof MentionSource>[1] = {},
) {
  const value = new MentionSource({
    getCachedVaultFiles: () => [file('notes/Alpha.md', 5)],
    getCachedVaultFolders: () => [{ name: 'notes', path: 'notes' }],
    ...overrides,
  }, options);
  return { source: value };
}

describe('MentionSource', () => {
  it('distinguishes vault file types by the final extension and keeps folder icons', () => {
    const icons = {
      'Note.md': 'file-text',
      'Scan.PDF': 'book-open',
      'Photo.raw.JpG': 'image',
      'Recording.m4a': 'music',
      'Clip.mp4': 'video',
      'Board.canvas': 'layout-dashboard',
      'Inventory.base': 'database',
      'Data.csv': 'table',
      'Page.html': 'file-code',
      'Backup.md.bak': 'file',
      'README': 'file',
    };
    const { source: value } = source({
      getCachedVaultFiles: () => Object.keys(icons).map(name => file(`Media.png/${name}`)),
      getCachedVaultFolders: () => [{ name: 'Media.png', path: 'Media.png' }],
    });
    const items = value.load(value.match('@', 1)!, new AbortController().signal);
    expect(Object.fromEntries(items.map(item => [item.label, item.icon]))).toEqual({ ...icons, 'Media.png/': 'folder' });
    value.destroy();
  });

  it('ranks a large matching vault with bounded comparison work', () => {
    const count = 4096;
    const files = Array.from({ length: count }, (_, index) =>
      file(`Note ${String((index * 2053) % count).padStart(4, '0')}.md`));
    const { source: value } = source({
      getCachedVaultFiles: () => files,
      getCachedVaultFolders: () => [],
    }, {
      getProfileItems: () => [{ id: 'profile:notes', kind: 'value', label: 'Research Notes', replacement: 'token ' }],
    });
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    let items;
    let comparisons;
    try {
      items = value.load(value.match('@Note', 5)!, new AbortController().signal);
      comparisons = compare.mock.calls.length;
    } finally {
      compare.mockRestore();
    }
    expect(items.map(item => item.id)).toEqual([
      ...Array.from({ length: 100 }, (_, index) => `vault-file:Note ${String(index).padStart(4, '0')}.md`),
      'profile:notes',
    ]);
    // Ranking the retained 100 suggestions should not sort all 4096 matches.
    expect(comparisons).toBeLessThan(count * 3);
  });

  it('ranks ancestor folders by their newest descendant and reflects timestamp changes', () => {
    const files = [file('Projects/old/a.md', 5), file('Projects/new/deep/b.md', 10), file('Projects/new/c.md', 2)];
    const { source: value } = source({
      getCachedVaultFiles: () => files,
      getCachedVaultFolders: () => [
        { name: 'Projects', path: 'Projects/' },
        { name: 'new', path: 'Projects\\new/' },
        { name: 'old', path: 'Projects/old' },
        { name: 'empty', path: 'Projects/empty' },
      ],
    });
    const lookup = () => value.load(value.match('@new', 4)!, new AbortController().signal);
    expect(lookup().map(item => item.id)).toEqual([
      'vault-folder:Projects/new', 'vault-file:Projects/new/deep/b.md', 'vault-file:Projects/new/c.md',
    ]);
    const folders = value.load(value.match('@Projects', 9)!, new AbortController().signal)
      .filter(item => item.id.startsWith('vault-folder:'));
    expect(folders.map(item => item.id)).toEqual([
      'vault-folder:Projects', 'vault-folder:Projects/new', 'vault-folder:Projects/old', 'vault-folder:Projects/empty',
    ]);
    files[1].stat.mtime = 1;
    expect(lookup().map(item => item.id)).toEqual([
      'vault-folder:Projects/new', 'vault-file:Projects/new/c.md', 'vault-file:Projects/new/deep/b.md',
    ]);
  });

  it('formats only retained suggestions while preserving file and folder ranking', async () => {
    const now = testDate().getTime();
    const files = Array.from({ length: 250 }, (_, index) => file(`folder${index % 60}/Note ${index}.md`, now + index + 1));
    const formatVaultFileMention = vi.fn((path: string) => `@${path} `);
    const { source: value } = source({
      getCachedVaultFiles: () => files,
      getCachedVaultFolders: () => Array.from({ length: 60 }, (_, index) => ({ name: `folder${index}`, path: `folder${index}` })),
    }, { formatVaultFileMention });
    const items = await value.load(value.match('@', 1)!, new AbortController().signal);
    expect(items).toHaveLength(150);
    expect(items.slice(0, 2)).toEqual([
      expect.objectContaining({ id: 'vault-file:folder9/Note 249.md', replacement: '@folder9/Note 249.md ' }),
      expect.objectContaining({ id: 'vault-folder:folder9', replacement: '@folder9/ ' }),
    ]);
    expect(formatVaultFileMention).toHaveBeenCalledTimes(100);
    files[0].stat.mtime = now + 1000;
    const updated = await value.load(value.match('@', 1)!, new AbortController().signal);
    expect(updated.slice(0, 2).map(item => item.id)).toEqual(['vault-file:folder0/Note 0.md', 'vault-folder:folder0']);
  });

  it('matches @ at a token boundary and keeps spaces only while a name still matches', () => {
    const { source: value } = source({
      getCachedVaultFiles: () => [file('notes/Alpha note.md', 5)],
      getCachedVaultFolders: () => [{ name: 'My Projects', path: 'My Projects' }],
    }, {
      getSessionItems: () => [
        { id: 'session:1', kind: 'value', label: 'Weekly review', replacement: 'token ', mtime: 1 },
      ],
    });
    const queryAt = (input: string) => value.match(input, input.length)?.query ?? null;
    expect(queryAt('Ask @Al')).toBe('Al');
    expect(queryAt('mail@example')).toBeNull();
    // Each kind of name keeps a spaced query open, by name or by path.
    expect(queryAt('@Alpha note')).toBe('Alpha note');
    expect(queryAt('@notes/alpha N')).toBe('notes/alpha N');
    expect(queryAt('@my proj')).toBe('my proj');
    expect(queryAt('@Weekly rev')).toBe('Weekly rev');
    // An unmatched word stays open until a space, then closes for the rest of the line.
    expect(queryAt('meet @3pm')).toBe('3pm');
    expect(queryAt('meet @3pm ')).toBeNull();
    expect(queryAt('meet @3pm tomorrow')).toBeNull();
    const completed = '@[A \\] B](claudian-session:conv-1-a) summarize this';
    expect(value.match(completed, completed.length)).toBeNull();
    expect(value.match(`${completed} @Al`, completed.length + 4)).toEqual(expect.objectContaining({ query: 'Al' }));
    value.destroy();
  });

  it('does not rescan the vault while an unmatched spaced query is extended', () => {
    let files = [file('notes/Alpha note.md', 5)];
    // Stable lists, as VaultMentionDataProvider returns them until the vault's structure changes.
    const folders = [{ name: 'notes', path: 'notes' }];
    const { source: value } = source({ getCachedVaultFiles: () => files, getCachedVaultFolders: () => folders });
    const queryAt = (input: string) => value.match(input, input.length)?.query ?? null;
    expect(queryAt('meet @3pm t')).toBeNull();
    // Extending the miss narrows its empty result: no vault entry is compared again.
    const compared = vi.spyOn(String.prototype, 'includes');
    try {
      expect(queryAt('meet @3pm to')).toBeNull();
      expect(queryAt('meet @3pm tomorrow')).toBeNull();
      expect(compared.mock.calls.filter(([needle]) => typeof needle === 'string' && needle.startsWith('3pm'))).toEqual([]);
    } finally {
      compared.mockRestore();
    }

    // Any other query forgets the rejection, so names added since then are found.
    expect(queryAt('meet ')).toBeNull();
    // The vault index replaces its list on structural change.
    files = [...files, file('3pm tomorrow.md', 6)];
    expect(queryAt('meet @3pm tomorrow')).toBe('3pm tomorrow');
    // Vault invalidation also forgets it.
    expect(queryAt('@new n')).toBeNull();
    files = [...files, file('New note.md', 7)];
    value.invalidate();
    expect(queryAt('@new no')).toBe('new no');
    value.destroy();
  });

  it('names Vault files and folders apart from their location and selects the full path', async () => {
    const now = testDate().getTime();
    const { source: value } = source({
      getCachedVaultFiles: () => [
        file('Work/Slides/Acme/slides.html', now), file('Work/Slides/Birch/slides.html', now - 1), file('Slides Builder.md', now - 2),
      ],
      getCachedVaultFolders: () => [{ name: 'Slides', path: 'Work\\Slides/' }, { name: 'Slides archive', path: 'Slides archive' }],
    });
    const match = value.match('@slides', 7)!;
    const items = await value.load(match, new AbortController().signal);
    // Same-named files stay distinguishable by folder; vault root entries have no location to show.
    expect(items.map(item => [item.label, item.detail, item.ariaLabel, item.replacement])).toEqual([
      ['slides.html', 'Work/Slides/Acme', 'Work/Slides/Acme/slides.html', '@Work/Slides/Acme/slides.html '],
      ['Slides/', 'Work', 'Work/Slides/', '@Work/Slides/ '],
      ['slides.html', 'Work/Slides/Birch', 'Work/Slides/Birch/slides.html', '@Work/Slides/Birch/slides.html '],
      ['Slides Builder.md', undefined, 'Slides Builder.md', '@Slides Builder.md '],
      ['Slides archive/', undefined, 'Slides archive/', '@Slides archive/ '],
    ]);
    expect(value.select(items[0], match)).toEqual({ kind: 'replace', text: '@Work/Slides/Acme/slides.html ' });
    value.destroy();
  });

  it('resolves files inside a Vault Agents folder', async () => {
    const { source: value } = source({
      getCachedVaultFiles: () => [file('Agents/reviewer.md')],
      getCachedVaultFolders: () => [{ name: 'Agents', path: 'Agents' }],
    });
    const match = value.match('@Agents/rev', 11)!;
    const [item] = await value.load(match, new AbortController().signal);
    expect(item).toEqual(expect.objectContaining({
      kind: 'value', replacement: '@Agents/reviewer.md ',
    }));
    value.destroy();
  });
});

it('ranks exact and prefix profiles before vault items and substring profiles after them, in the given order', () => {
  const now = testDate().getTime();
  const names = ['Code Reviewer'];
  const { source: value } = source({
    getCachedVaultFiles: () => [file('review-notes.md', now)],
    getCachedVaultFolders: () => [{ name: 'Reviews', path: 'Reviews' }],
  }, {
    getProfileItems: () => names.map(label => ({ id: label, kind: 'value', label, replacement: label })),
    getSessionItems: () => [{ id: 'session:1', kind: 'value', label: 'Team review', replacement: 'token ', mtime: now }],
  });
  const signal = new AbortController().signal;
  const labels = (query: string) => value.load(value.match(query, query.length)!, signal).map(item => item.label);
  expect(labels('@rev')).toEqual(['review-notes.md', 'Reviews/', 'Team review', 'Code Reviewer']);

  names.push('Book Reviewer', 'Review Pro', 'Review', 'Review Lite', 'Writer');
  expect(labels('@review')).toEqual([
    'Review', 'Review Pro', 'Review Lite', 'review-notes.md', 'Reviews/', 'Team review', 'Code Reviewer', 'Book Reviewer',
  ]);
  expect(labels('@').slice(0, names.length)).toEqual([
    'Code Reviewer', 'Book Reviewer', 'Review Pro', 'Review', 'Review Lite', 'Writer',
  ]);
});

it('mixes opt-in sessions with files by prefix then recency, including the empty query', async () => {
  const now = testDate().getTime();
  const { source: value } = source({
    getCachedVaultFolders: () => [],
    getCachedVaultFiles: () => [file('Alpha.md', now)],
  }, {
    getSessionItems: () => [
      { id: 'session:1', kind: 'value', label: 'Alpha review', replacement: 'token ', mtime: now - 1 },
      { id: 'session:2', kind: 'value', label: 'Review Alpha', replacement: 'token2 ', mtime: now + 1 },
    ],
  });
  const signal = new AbortController().signal;
  expect((await value.load(value.match('@', 1)!, signal)).map(item => item.id))
    .toEqual(['session:2', 'vault-file:Alpha.md', 'session:1']);
  expect((await value.load(value.match('@Alpha', 6)!, signal)).map(item => item.id))
    .toEqual(['vault-file:Alpha.md', 'session:1', 'session:2']);
  expect(await value.load(value.match('@missing', 8)!, signal)).toEqual([]);
});

describe('MentionSource vault scans', () => {
  function countCalls<T>(method: 'includes' | 'toLocaleLowerCase', run: () => T): { calls: number; result: T } {
    const spy = vi.spyOn(String.prototype, method);
    try {
      const result = run();
      return { calls: spy.mock.calls.length, result };
    } finally {
      spy.mockRestore();
    }
  }

  it('lowercases vault names once per vault list and scans each entry at most once per spaced keystroke', () => {
    // Stable lists, as VaultMentionDataProvider returns them until the vault's structure changes.
    const files = Array.from({ length: 500 }, (_, index) => file(`Folder${index % 10}/Note ${index}.md`, index));
    const folders = Array.from({ length: 10 }, (_, index) => ({ name: `Folder${index}`, path: `Folder${index}` }));
    const entries = files.length + folders.length;
    const { source: value } = source({ getCachedVaultFiles: () => files, getCachedVaultFolders: () => folders });
    const signal = new AbortController().signal;
    const keystroke = (input: string) => {
      const match = value.match(input, input.length);
      return match ? value.load(match, signal) : null;
    };
    expect(keystroke('@')).toHaveLength(110);

    // Only the typed query is lowercased on later keystrokes, not every vault name.
    const lowered = countCalls('toLocaleLowerCase', () => keystroke('@note 123'));
    expect(lowered.result?.map(item => item.id)).toEqual(['vault-file:Folder3/Note 123.md']);
    expect(lowered.calls).toBeLessThanOrEqual(4);

    // match() and load() share one scan for a spaced query, which narrows the previous query's matches.
    const scanned = countCalls('includes', () => keystroke('@note 12'));
    expect(scanned.result).toHaveLength(11);
    expect(scanned.calls).toBeLessThanOrEqual(2 * entries);
    const narrowed = countCalls('includes', () => keystroke('@note 123'));
    expect(narrowed.result).toHaveLength(1);
    expect(narrowed.calls).toBeLessThanOrEqual(2 * 11);
    // Arrow keys and Enter re-check the open query without rescanning.
    expect(countCalls('includes', () => value.match('@note 123', 9)).calls).toBe(0);
  });

  it('ranks like a full sort of every match while names, timestamps, and vault lists change', () => {
    let seed = 20_251_205;
    const random = () => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return seed / 4_294_967_296;
    };
    const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
    const directories = ['Projects', 'Projects/Alpha', 'Projects/Alpha/Notes', 'Äpfel', 'ÉCOLE', 'Archive/İstanbul', 'Ω'];
    const names = ['Alpha', 'alpha beta', 'Äpfel liste', 'École notes', 'İstanbul trip', 'Note', 'note two', 'Ω test', 'Beta'];
    const extensions = ['md', 'canvas', 'png'];
    const createFile = (index: number) => {
      const directory = random() < 0.15 ? '' : `${pick(directories)}/`;
      return file(`${directory}${pick(names)} ${index}.${pick(extensions)}`, Math.floor(random() * 6));
    };
    let files = Array.from({ length: 260 }, (_, index) => createFile(index));
    let nextIndex = files.length;
    // Provider folders keep their raw paths; separators and trailing slashes vary.
    let folders = [
      ...directories.map(path => ({ name: path.split('/').pop()!, path })),
      { name: 'Alpha', path: 'Projects\\Alpha/' },
      { name: 'Empty alpha', path: 'Empty alpha' },
      { name: 'root', path: '/' },
    ];
    const sessions = [
      { id: 'session:a', kind: 'value' as const, label: 'Alpha review', replacement: 'a ', mtime: 3 },
      { id: 'session:b', kind: 'value' as const, label: 'Note sync', replacement: 'b ', mtime: 9 },
    ];
    const { source: value } = source({
      getCachedVaultFiles: () => files,
      getCachedVaultFolders: () => folders,
    }, { getSessionItems: () => sessions });

    /** Ranking spec: name prefix first, then newest, then file/folder/session, then name. */
    const expected = (rawQuery: string): string[] => {
      const query = rawQuery.toLocaleLowerCase();
      const has = (...fields: string[]) => fields.some(field => field.toLocaleLowerCase().includes(query));
      type Row = { id: string; name: string; mtime: number; rank: number };
      const order = (left: Row, right: Row) => {
        const leftStarts = left.name.toLocaleLowerCase().startsWith(query);
        const rightStarts = right.name.toLocaleLowerCase().startsWith(query);
        if (leftStarts !== rightStarts) return leftStarts ? -1 : 1;
        return (right.mtime - left.mtime) || (left.rank - right.rank) || left.name.localeCompare(right.name);
      };
      const folderRows = folders
        .map(folder => ({ name: folder.name, path: folder.path.replace(/\\/g, '/').replace(/\/+$/, '') }))
        .filter(folder => folder.path && has(folder.name, folder.path))
        .map(folder => ({
          id: `vault-folder:${folder.path}`, name: folder.name, rank: 1,
          mtime: Math.max(0, ...files.filter(item => item.path.startsWith(`${folder.path}/`)).map(item => item.stat.mtime)),
        }))
        .sort(order).slice(0, 50);
      const fileRows = files.filter(item => has(item.name, item.path))
        .map(item => ({ id: `vault-file:${item.path}`, name: item.name, mtime: item.stat.mtime, rank: 0 }))
        .sort(order).slice(0, 100);
      const sessionRows = sessions.filter(item => has(item.label))
        .map(item => ({ id: item.id, name: item.label, mtime: item.mtime, rank: 2 }));
      return [...folderRows, ...fileRows, ...sessionRows].sort(order).map(row => row.id);
    };

    const targets = ['alpha beta', 'ÄPFEL', 'école n', 'İstanbul', 'note two', 'projects/alpha/', 'Ω t', 'png', 'zz top', 'a', 'Note 1'];
    const signal = new AbortController().signal;
    const mismatches: unknown[] = [];
    let compared = 0;
    let closed = 0;
    for (let round = 0; round < 40; round++) {
      // A non-mention input ends the previous typing session, as any other query does in the composer.
      value.match('x', 1);
      const target = pick(targets);
      for (let length = 0; length <= target.length; length++) {
        const input = `@${target.slice(0, length)}`;
        const roll = random();
        if (roll < 0.2) {
          // Content edits replace `stat` on the same TFile without replacing the vault list, as Obsidian does.
          for (let edit = 0; edit < 5; edit++) {
            const edited = pick(files);
            edited.stat = { ...edited.stat, mtime: Math.floor(random() * 6) };
          }
        } else if (roll < 0.3) {
          const removed = Math.floor(random() * files.length);
          files = random() < 0.5
            ? [...files, createFile(nextIndex++)]
            : files.filter((_, index) => index !== removed);
          if (random() < 0.3) folders = [...folders, { name: 'Alpha extra', path: 'Projects/Alpha extra' }];
        }
        // Repeat some keystrokes, as arrow keys re-check the open query and a reload re-runs it,
        // and backspace over others.
        const repeats = random() < 0.3 ? 2 : 1;
        const inputs = [...Array<string>(repeats).fill(input), ...(length > 1 && random() < 0.2 ? [input.slice(0, -1), input] : [])];
        for (const input of inputs) {
          const query = input.slice(1).toLocaleLowerCase();
          // A spaced query closes exactly when nothing in the current vault matches it.
          const shouldClose = /\s/.test(query) && expected(query).length === 0;
          const match = value.match(input, input.length);
          if (match) {
            const actual = value.load(match, signal).map(item => item.id);
            const wanted = expected(match.query);
            if (JSON.stringify(actual) !== JSON.stringify(wanted)) mismatches.push({ input, actual, wanted });
            compared++;
          } else {
            closed++;
          }
          if (!match !== shouldClose) mismatches.push({ input, closed: !match, shouldClose });
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(compared).toBeGreaterThan(200);
    expect(closed).toBeGreaterThan(0);
  });
});
