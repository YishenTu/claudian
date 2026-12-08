import {
  decodeLinkedContentPathFields,
  normalizeLinkedContentPath,
} from '@/core/path/LinkedContentPath';

describe('normalizeLinkedContentPath', () => {
  it.each([
    ['Notes/Plan.md', 'Notes/Plan.md'],
    ['Notes\\Plan.md', 'Notes/Plan.md'],
    ['./Projects//Roadmap/./Draft.md/', 'Projects/Roadmap/Draft.md'],
    ['Missing/Future.md', 'Missing/Future.md'],
  ])('normalizes %o to %o', (input, expected) => {
    expect(normalizeLinkedContentPath(input)).toBe(expected);
  });

  it.each([
    '',
    '.',
    './',
    '/absolute/path',
    'C:\\Vault\\Note.md',
    '\\outside\\Note.md',
    '\\\\server\\share\\Note.md',
    '../escape.md',
    'Notes/../escape.md',
    'Notes/\u0000bad.md',
    'Notes/\u001fbad.md',
  ])('rejects unsafe path %o', (input) => {
    expect(normalizeLinkedContentPath(input)).toBeNull();
  });
});

describe('decodeLinkedContentPathFields', () => {
  it('reads a normalized path without migration and ignores a retired currentNote', () => {
    expect(decodeLinkedContentPathFields({
      linkedContentPath: 'Projects/Current',
      currentNote: 'Notes/Legacy.md',
    })).toEqual({
      path: 'Projects/Current',
      needsMigration: false,
    });
    expect(decodeLinkedContentPathFields({ currentNote: 'Notes/Legacy.md' })).toEqual({
      path: undefined,
      needsMigration: false,
    });
  });

  it('fails closed when the path is present but invalid', () => {
    expect(decodeLinkedContentPathFields({
      linkedContentPath: '../escape',
    })).toEqual({
      path: undefined,
      needsMigration: true,
    });
  });

  it('does not preserve the removed Vault root sentinel', () => {
    expect(decodeLinkedContentPathFields({ linkedContentPath: '.' })).toEqual({
      path: undefined,
      needsMigration: true,
    });
  });

  it('reports an absent target without migration', () => {
    expect(decodeLinkedContentPathFields({})).toEqual({
      path: undefined,
      needsMigration: false,
    });
  });
});
