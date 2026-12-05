import * as fsPromises from 'node:fs/promises';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { findLastJSONLLine } from '@/utils/jsonlTail';

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof fsPromises>('node:fs/promises');
  return { ...actual, open: vi.fn(actual.open) };
});

describe('findLastJSONLLine', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudian-jsonl-tail-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(fsPromises.open).mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  type PositionalRead = (handle: fsPromises.FileHandle, buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>;

  /** Opens files through a handle whose positional reads the test controls. */
  async function interceptReads(read: PositionalRead): Promise<void> {
    const actual = await vi.importActual<typeof fsPromises>('node:fs/promises');
    vi.mocked(fsPromises.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args);
      return new Proxy(handle, {
        get: (target, key) => {
          if (key === 'read') return (buffer: Buffer, offset: number, length: number, position: number) => read(target, buffer, offset, length, position);
          const value = Reflect.get(target, key) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    });
  }

  function write(content: string): string {
    const file = path.join(dir, 'history.jsonl');
    fs.writeFileSync(file, content);
    return file;
  }

  function modelOf(line: string): string | null {
    try {
      const record = JSON.parse(line) as { model?: unknown };
      return typeof record.model === 'string' ? record.model : null;
    } catch {
      return null;
    }
  }

  it('returns the newest matching line and the byte offset past its content', async () => {
    const content = '{"model":"a"}\n{"model":"é"}\n{"other":1}\n{"model":';
    const file = write(content);

    await expect(findLastJSONLLine(file, modelOf)).resolves.toEqual({
      kind: 'found',
      value: 'é',
      end: Buffer.byteLength('{"model":"a"}\n{"model":"é"}'),
    });
  });

  it('distinguishes a file with no match, an empty file, and an unreadable file', async () => {
    await expect(findLastJSONLLine(write('{"other":1}\n\n{"other":2}\n'), modelOf)).resolves.toEqual({ kind: 'absent' });
    await expect(findLastJSONLLine(write(''), modelOf)).resolves.toEqual({ kind: 'absent' });
    await expect(findLastJSONLLine(path.join(dir, 'missing.jsonl'), modelOf)).resolves.toBeNull();
  });

  it('reports a match beyond the largest window as too large instead of absent', async () => {
    const file = write(`{"model":"old"}\n${'{"other":1}\n'.repeat(20)}`);

    await expect(findLastJSONLLine(file, modelOf, { initialWindowBytes: 16, maxWindowBytes: 64 }))
      .resolves.toEqual({ kind: 'too-large' });
    await expect(findLastJSONLLine(file, modelOf, { initialWindowBytes: 16, maxWindowBytes: 1024 }))
      .resolves.toEqual({ kind: 'found', value: 'old', end: 15 });
  });

  it('finds lines longer than a window and tests each whole line exactly once', async () => {
    const long = `{"model":"${'x'.repeat(300)}","pad":"€"}`;
    const lines = ['{"model":"head"}', long, ...Array.from({ length: 12 }, (_, index) => `{"n":${index}}`), '{"partial":'];
    const file = write(lines.join('\n'));
    const seen: string[] = [];

    const search = await findLastJSONLLine(file, line => {
      seen.push(line);
      return modelOf(line);
    }, { initialWindowBytes: 8, maxWindowBytes: 4096 });

    expect(search).toEqual({ kind: 'found', value: 'x'.repeat(300), end: Buffer.byteLength(lines.slice(0, 2).join('\n')) });
    expect(seen).toEqual(lines.slice(1).reverse());
  });

  it('agrees with a forward scan on random files and window sizes', async () => {
    let seed = 7;
    const random = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % limit;
    };
    const pieces = ['{"model":"m', '{"other":1}', '', '{"model":"é€', '{"model":', '\r'];
    for (let round = 0; round < 200; round += 1) {
      const lines = Array.from({ length: random(12) }, () => {
        const piece = pieces[random(pieces.length)];
        return piece.startsWith('{"model":"') ? `${piece}${random(1000)}${'y'.repeat(random(40))}"}` : piece;
      });
      const content = lines.join('\n');
      const file = write(content);
      let expected: { kind: 'found'; value: string; end: number } | { kind: 'absent' } = { kind: 'absent' };
      let offset = 0;
      for (const line of lines) {
        offset += Buffer.byteLength(line);
        const value = modelOf(line);
        if (value !== null) expected = { kind: 'found', value, end: offset };
        offset += 1;
      }

      await expect(findLastJSONLLine(file, modelOf, {
        initialWindowBytes: 1 + random(32),
        maxWindowBytes: 64 * 1024,
      })).resolves.toEqual(expected);
    }
  });

  it('reads each window completely even when the file system returns short reads', async () => {
    const file = write('{"model":"a"}\n{"model":"b"}\n');
    await interceptReads((handle, buffer, offset, length, position) => handle.read(buffer, offset, Math.min(length, 5), position));

    await expect(findLastJSONLLine(file, modelOf)).resolves.toEqual({ kind: 'found', value: 'b', end: 27 });
  });

  it('gives up on a read that stalls instead of waiting for it', async () => {
    const file = write('{"model":"a"}\n');
    await interceptReads(() => new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const search = findLastJSONLLine(file, modelOf);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(search).resolves.toBeNull();
  });
});
