import { parser } from '@lezer/markdown';
import { App, TFile, TFolder } from 'obsidian';

import { replaceImageEmbedsWithHTML } from '@/utils/imageEmbed';

type LinkResolver = (
  linkPath: string,
  sourcePath: string,
  files: Map<string, TFile>
) => TFile | null | undefined;

// Mock App and vault for testing
function createMockApp(files: Map<string, string> = new Map(), resolveLink?: LinkResolver): App {
  const mockFiles = new Map<string, TFile>();
  files.forEach((_resourcePath, filePath) => {
    mockFiles.set(filePath, {
      path: filePath,
      basename: filePath.split('/').pop()?.replace(/\.[^.]+$/, '') || filePath,
    } as TFile);
  });

  return {
    vault: {
      getAbstractFileByPath: (path: string) => mockFiles.get(path) || null,
      getResourcePath: (file: TFile) => files.get(file.path) || `app://local/${file.path}`,
    },
    metadataCache: {
      getFirstLinkpathDest: (linkPath: string, sourcePath: string) => {
        const resolved = resolveLink?.(linkPath, sourcePath, mockFiles);
        if (resolved !== undefined) {
          return resolved;
        }

        // Try to find by basename
        for (const [path, file] of mockFiles) {
          if (path.endsWith(linkPath) || path === linkPath) {
            return file;
          }
        }
        return null;
      },
    },
  } as unknown as App;
}

describe('replaceImageEmbedsWithHTML', () => {
  describe('basic image embeds', () => {
    it('replaces image embed with folder path', () => {
      const app = createMockApp(new Map([['assets/photo.jpg', 'app://local/assets/photo.jpg']]));
      const result = replaceImageEmbedsWithHTML('![[assets/photo.jpg]]', app);

      expect(result).toContain('src="app://local/assets/photo.jpg"');
    });

    it('replaces image embeds in text but preserves image embed syntax in inline code', () => {
      const app = createMockApp(new Map([
        ['visible.png', 'app://local/visible.png'],
        ['literal.png', 'app://local/literal.png'],
      ]));

      const result = replaceImageEmbedsWithHTML(
        'Visible ![[visible.png]] and `literal ![[literal.png]]`',
        app
      );

      expect(result).toBe(
        'Visible <span class="claudian-embedded-image"><img src="app://local/visible.png" alt="visible"></span> and `literal ![[literal.png]]`'
      );
    });
  });

  describe.each([true, false])('escaped markers with resolved image=%s', resolved => {
    it.each([
      [0, false],
      [1, true],
      [2, false],
      [3, true],
    ])('respects escape parity with %i preceding backslashes', (count, escaped) => {
      const app = createMockApp(resolved ? new Map([['image.png', 'app://local/image.png']]) : new Map());
      const prefix = '\\'.repeat(count);
      const markdown = `${prefix}![[image.png]]`;
      const active = resolved
        ? '<span class="claudian-embedded-image"><img src="app://local/image.png" alt="image"></span>'
        : '<span class="claudian-embedded-image-fallback">![[image.png]]</span>';

      expect(replaceImageEmbedsWithHTML(markdown, app)).toBe(escaped ? markdown : prefix + active);
    });
  });

  it('preserves escaped markers while replacing an active neighboring embed', () => {
    const app = createMockApp(new Map([['image.png', 'app://local/image.png']]));
    const escaped = '\\![[image.png]]';
    const markdown = `${escaped} beside ![[image.png]]`;

    expect(replaceImageEmbedsWithHTML(markdown, app)).toBe(
      `${escaped} beside <span class="claudian-embedded-image"><img src="app://local/image.png" alt="image"></span>`
    );
  });

  describe('code syntax', () => {
    it('preserves image embed syntax in backtick and tilde fences', () => {
      const app = createMockApp(new Map([
        ['visible.png', 'app://local/visible.png'],
        ['backtick.png', 'app://local/backtick.png'],
        ['tilde.png', 'app://local/tilde.png'],
      ]));
      const markdown = [
        '![[visible.png]]',
        '',
        '```md',
        '![[backtick.png]]',
        '```',
        '',
        '~~~md',
        '![[tilde.png]]',
        '~~~',
      ].join('\n');

      const result = replaceImageEmbedsWithHTML(markdown, app);

      expect(result).toContain('src="app://local/visible.png"');
      expect(result).toContain('```md\n![[backtick.png]]\n```');
      expect(result).toContain('~~~md\n![[tilde.png]]\n~~~');
      expect(result).not.toContain('src="app://local/backtick.png"');
      expect(result).not.toContain('src="app://local/tilde.png"');
    });

    it('preserves image embed syntax in indented code', () => {
      const app = createMockApp(new Map([
        ['visible.png', 'app://local/visible.png'],
        ['literal.png', 'app://local/literal.png'],
      ]));

      const result = replaceImageEmbedsWithHTML(
        '![[visible.png]]\n\n    ![[literal.png]]',
        app
      );

      expect(result).toContain('src="app://local/visible.png"');
      expect(result).toContain('\n\n    ![[literal.png]]');
      expect(result).not.toContain('src="app://local/literal.png"');
    });
  });

  describe('alt text and dimensions', () => {
    it('uses alt text from wikilink', () => {
      const app = createMockApp(new Map([['image.png', 'app://local/image.png']]));
      const result = replaceImageEmbedsWithHTML('![[image.png|My Alt Text]]', app);

      expect(result).toContain('alt="My Alt Text"');
    });

    it('applies width dimension from alt text', () => {
      const app = createMockApp(new Map([['image.png', 'app://local/image.png']]));
      const result = replaceImageEmbedsWithHTML('![[image.png|300]]', app);

      expect(result).toContain('style="width: 300px;"');
      // A size spec is not a description; the file name stays the accessible name.
      expect(result).toContain('alt="image"');
    });

    it('applies width and height dimensions', () => {
      const app = createMockApp(new Map([['image.png', 'app://local/image.png']]));
      const result = replaceImageEmbedsWithHTML('![[image.png|200x150]]', app);

      expect(result).toContain('style="width: 200px; height: 150px;"');
      expect(result).toContain('alt="image"');
    });

    it('uses basename as alt when no alt text provided', () => {
      const app = createMockApp(new Map([['folder/my-image.png', 'app://local/folder/my-image.png']]));
      const result = replaceImageEmbedsWithHTML('![[folder/my-image.png]]', app);

      expect(result).toContain('alt="my-image"');
    });
  });

  describe('supported image extensions', () => {
    const extensions = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'];

    extensions.forEach((ext) => {
      it(`replaces .${ext} image embed`, () => {
        const app = createMockApp(new Map([[`image.${ext}`, `app://local/image.${ext}`]]));
        const result = replaceImageEmbedsWithHTML(`![[image.${ext}]]`, app);

        expect(result).toContain('<img');
        expect(result).toContain(`src="app://local/image.${ext}"`);
      });
    });

    it('handles uppercase extensions (case-insensitive)', () => {
      const app = createMockApp(new Map([['photo.PNG', 'app://local/photo.PNG']]));
      const result = replaceImageEmbedsWithHTML('![[photo.PNG]]', app);

      expect(result).toContain('<img');
    });

    it('handles mixed case extensions', () => {
      const app = createMockApp(new Map([['image.JpG', 'app://local/image.JpG']]));
      const result = replaceImageEmbedsWithHTML('![[image.JpG]]', app);

      expect(result).toContain('<img');
    });
  });

  describe('non-image embeds (should pass through)', () => {
    it('leaves markdown file embed unchanged', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('![[note.md]]', app);

      expect(result).toBe('![[note.md]]');
    });

    it('leaves pdf embed unchanged', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('![[document.pdf]]', app);

      expect(result).toBe('![[document.pdf]]');
    });

    it('leaves audio embed unchanged', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('![[audio.mp3]]', app);

      expect(result).toBe('![[audio.mp3]]');
    });

    it('processes only image embeds in mixed content', () => {
      const app = createMockApp(new Map([['image.png', 'app://local/image.png']]));
      const result = replaceImageEmbedsWithHTML('![[note.md]] and ![[image.png]]', app);

      expect(result).toContain('![[note.md]]');
      expect(result).toContain('<img');
    });
  });

  describe('file not found (fallback)', () => {
    it('shows fallback when image file not found', () => {
      const app = createMockApp(); // Empty vault
      const result = replaceImageEmbedsWithHTML('![[missing.png]]', app);

      expect(result).toContain('class="claudian-embedded-image-fallback"');
      expect(result).toContain('![[missing.png]]');
    });

    it('escapes HTML in fallback wikilink', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('![[<script>alert(1)</script>.png]]', app);

      expect(result).not.toContain('<script>');
      expect(result).toContain('&lt;script&gt;');
    });
  });

  describe('Obsidian attachment preferences', () => {
    it.each([
      ['- Attachments', '', '- Attachments/image.png'],
      ['configured//media/', '', 'configured/media/image.png'],
      ['$TASK_LITERAL', '', '$TASK_LITERAL/image.png'],
      ['~', '', '~/image.png'],
      ['.', 'Trip/Plan.md', 'Trip/image.png'],
      ['./', 'Trip/Plan.md', 'Trip/image.png'],
      ['./media', 'Trip/Plan.md', 'Trip/media/image.png'],
      ['./media', 'Plan.md', 'media/image.png'],
    ])('looks in %s for a source of "%s"', (folder, sourcePath, expectedPath) => {
      const app = createMockApp(
        new Map([[expectedPath, 'app://local/' + expectedPath], ['Other/image.png', 'app://local/Other/image.png']]),
        (_, source, files) => source ? null : files.get('Other/image.png'),
      );
      Object.assign(app.vault, { getConfig: (key: string) => key === 'attachmentFolderPath' ? folder : undefined });

      const result = replaceImageEmbedsWithHTML('![[image.png]]', app, { sourcePath });
      expect(result).toContain(`src="app://local/${expectedPath}"`);
    });

    it.each([
      ['assets', '', 'Assets'],
      ['Cafe\u0301', '', 'Café'],
      ['Trip\\Photos', '', 'Trip/Photos'],
      ['./photos', 'Trip/Plan.md', 'Trip/Photos'],
    ])('prefers the actual attachment folder for %s over a duplicate basename', (preference, sourcePath, path) => {
      const app = new App();
      const folder = Object.assign(new TFolder(), { path });
      const photo = Object.assign(new TFile(), { path: path + '/photo.png', basename: 'photo' });
      const other = Object.assign(new TFile(), { path: 'A/photo.png', basename: 'photo' });
      Object.assign(app.vault, { getConfig: () => preference });
      app.vault.getAllLoadedFiles = () => [other, folder, photo];
      app.vault.getResourcePath = file => 'app://local/' + file.path;
      app.metadataCache.getFirstLinkpathDest = () => sourcePath ? null : other;

      const result = replaceImageEmbedsWithHTML('![[photo.png]]', app, { sourcePath });
      expect(result).toContain('src="app://local/' + photo.path + '"');
    });

    it('skips the attachment preference for non-images and images resolved by the note or exact path', () => {
      const app = createMockApp(
        new Map([['Trip/photo.png', 'app://local/Trip/photo.png']]),
        (link, source, files) => source && link === 'photo.png' ? files.get('Trip/photo.png') : null,
      );
      const getConfig = vi.fn(() => 'assets');
      Object.assign(app.vault, { getConfig });

      expect(replaceImageEmbedsWithHTML('![[Notes.md]]', app)).toBe('![[Notes.md]]');
      expect(replaceImageEmbedsWithHTML('![[Trip/photo.png]]', app)).toContain('app://local/Trip/photo.png');
      expect(replaceImageEmbedsWithHTML('![[photo.png]]', app, { sourcePath: 'Trip/Plan.md' }))
        .toContain('app://local/Trip/photo.png');
      expect(getConfig).not.toHaveBeenCalled();
    });

    it.each(['assets', undefined])('reads the fallback folder %s only once per render', preference => {
      const app = createMockApp(new Map([
        ['Other/a.png', 'app://local/Other/a.png'],
        ['Other/b.png', 'app://local/Other/b.png'],
        ['assets/a.png', 'app://local/assets/a.png'],
        ['assets/b.png', 'app://local/assets/b.png'],
      ]));
      const getConfig = vi.fn(() => preference);
      Object.assign(app.vault, { getConfig });

      const result = replaceImageEmbedsWithHTML('![[a.png]] ![[b.png]]', app);
      const expected = preference ?? 'Other';
      expect(result).toContain('app://local/' + expected + '/a.png');
      expect(result).toContain('app://local/' + expected + '/b.png');
      expect(getConfig).toHaveBeenCalledTimes(1);
    });

    it('reads the current attachment setting and skips note-relative folders without a source', () => {
      const app = createMockApp(new Map([
        ['Other/image.png', 'app://local/Other/image.png'],
        ['media/image.png', 'app://local/media/image.png'],
      ]));
      let folder = 'media';
      Object.assign(app.vault, { getConfig: () => folder });
      const render = () => replaceImageEmbedsWithHTML('![[image.png]]', app);
      expect(render()).toContain('app://local/media/image.png');
      folder = './media';
      expect(render()).toContain('app://local/Other/image.png');
      folder = '/';
      expect(render()).toContain('app://local/Other/image.png');
    });

    it('prefers an exact vault path over the attachment folder', () => {
      const app = createMockApp(new Map([
        ['image.png', 'app://local/image.png'],
        ['attachments/image.png', 'app://local/attachments/image.png'],
      ]));
      Object.assign(app.vault, { getConfig: () => 'attachments' });
      expect(replaceImageEmbedsWithHTML('![[image.png]]', app)).toContain('src="app://local/image.png"');
    });
  });

  describe('source path resolution', () => {
    it('passes source path into Obsidian link resolution for ambiguous image embeds', () => {
      const app = createMockApp(
        new Map([
          ['section-a/image.png', 'app://local/section-a/image.png'],
          ['section-b/image.png', 'app://local/section-b/image.png'],
        ]),
        (linkPath, sourcePath, files) => {
          if (linkPath === 'image.png' && sourcePath === 'section-b/note.md') {
            return files.get('section-b/image.png');
          }
          return files.get('section-a/image.png');
        }
      );

      const result = replaceImageEmbedsWithHTML('![[image.png]]', app, {
        sourcePath: 'section-b/note.md',
      });

      expect(result).toContain('src="app://local/section-b/image.png"');
      expect(result).not.toContain('section-a/image.png');
    });

    it('keeps direct path before attachment folder fallback when native resolution misses for a note source path', () => {
      const app = createMockApp(
        new Map([
          ['image.png', 'app://local/image.png'],
          ['attachments/image.png', 'app://local/attachments/image.png'],
        ]),
        () => null
      );

      Object.assign(app.vault, { getConfig: () => 'attachments' });
      const result = replaceImageEmbedsWithHTML('![[image.png]]', app, { sourcePath: 'note.md' });

      expect(result).toContain('src="app://local/image.png"');
      expect(result).not.toContain('app://local/attachments/image.png');
    });

    it('falls back to the attachment folder when native resolution and direct path miss for a note source path', () => {
      const app = createMockApp(
        new Map([['attachments/image.png', 'app://local/attachments/image.png']]),
        () => null
      );

      Object.assign(app.vault, { getConfig: () => 'attachments' });
      const result = replaceImageEmbedsWithHTML('![[image.png]]', app, { sourcePath: 'note.md' });

      expect(result).toContain('src="app://local/attachments/image.png"');
    });

    it('preserves the vault-root hit when source path is blank', () => {
      const app = createMockApp(
        new Map([
          ['image.png', 'app://local/image.png'],
          ['section/image.png', 'app://local/section/image.png'],
        ]),
        (linkPath, _sourcePath, files) =>
          linkPath === 'image.png' ? files.get('image.png') ?? null : null
      );

      const result = replaceImageEmbedsWithHTML('![[image.png]]', app, { sourcePath: '' });

      expect(result).toContain('src="app://local/image.png"');
      expect(result).not.toContain('app://local/section/image.png');
    });

    it('falls back to native resolution when source path is blank and direct and media paths miss', () => {
      const app = createMockApp(
        new Map([['section/image.png', 'app://local/section/image.png']]),
        (linkPath, sourcePath, files) =>
          linkPath === 'image.png' && sourcePath === ''
            ? files.get('section/image.png') ?? null
            : null
      );

      Object.assign(app.vault, { getConfig: () => 'media' });
      const result = replaceImageEmbedsWithHTML('![[image.png]]', app);

      expect(result).toContain('src="app://local/section/image.png"');
      expect(result).not.toContain('claudian-embedded-image-fallback');
    });
  });

  describe('multiple image embeds', () => {
    it('replaces multiple images in text', () => {
      const app = createMockApp(
        new Map([
          ['a.png', 'app://local/a.png'],
          ['b.png', 'app://local/b.png'],
        ])
      );
      const result = replaceImageEmbedsWithHTML('![[a.png]] and ![[b.png]]', app);

      expect(result).toContain('src="app://local/a.png"');
      expect(result).toContain('src="app://local/b.png"');
    });

    it('replaces consecutive image embeds', () => {
      const app = createMockApp(
        new Map([
          ['1.png', 'app://local/1.png'],
          ['2.png', 'app://local/2.png'],
        ])
      );
      const result = replaceImageEmbedsWithHTML('![[1.png]]![[2.png]]', app);

      expect((result.match(/<img/g) || []).length).toBe(2);
    });
  });

  describe('HTML escaping (security)', () => {
    it('escapes HTML in image src', () => {
      const app = createMockApp(new Map([['test.png', 'app://local/path"><script>alert(1)</script>']]));
      const result = replaceImageEmbedsWithHTML('![[test.png]]', app);

      expect(result).not.toContain('<script>');
      expect(result).toContain('&lt;script&gt;');
    });

    it('escapes HTML in alt text', () => {
      const app = createMockApp(new Map([['test.png', 'app://local/test.png']]));
      const result = replaceImageEmbedsWithHTML('![[test.png|<b>bold</b>]]', app);

      expect(result).not.toContain('<b>');
      expect(result).toContain('&lt;b&gt;');
    });
  });

  describe('edge cases', () => {
    it('handles empty string', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('', app);

      expect(result).toBe('');
    });

    it.each([
      'Just plain text',
      'A [[note]] link and a Markdown image ![photo](photo.png).',
      'An incomplete embed ![',
    ])('skips parsing text without embed markers: %s', markdown => {
      const app = createMockApp();
      const parse = vi.spyOn(parser, 'parse');
      try {
        expect(replaceImageEmbedsWithHTML(markdown, app)).toBe(markdown);
        expect(parse).not.toHaveBeenCalled();
      } finally {
        parse.mockRestore();
      }
    });

    it('handles incomplete embed syntax', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('![[incomplete', app);

      expect(result).toBe('![[incomplete');
    });

    it('handles multiple sequential calls (regex lastIndex reset)', () => {
      const app = createMockApp(new Map([['a.png', 'app://local/a.png']]));

      // First call
      const result1 = replaceImageEmbedsWithHTML('![[a.png]]', app);
      // Second call - would fail without lastIndex reset
      const result2 = replaceImageEmbedsWithHTML('![[a.png]]', app);

      expect(result1).toContain('<img');
      expect(result2).toContain('<img');
    });

    it('replaces image embeds in multiline content', () => {
      const app = createMockApp(new Map([['test.png', 'app://local/test.png']]));
      const result = replaceImageEmbedsWithHTML(
        'First paragraph\n\n![[test.png]]\n\nThird paragraph',
        app
      );

      expect(result).toContain('<img');
      expect(result).toContain('First paragraph');
      expect(result).toContain('Third paragraph');
    });

    it('handles special characters in filename', () => {
      const filename = 'photo (2024-01-01).png';
      const app = createMockApp(new Map([[filename, `app://local/${filename}`]]));
      const result = replaceImageEmbedsWithHTML(`![[${filename}]]`, app);

      expect(result).toContain('<img');
    });

    it('handles spaces in filename', () => {
      const filename = 'my long image name.png';
      const app = createMockApp(new Map([[filename, `app://local/${filename}`]]));
      const result = replaceImageEmbedsWithHTML(`![[${filename}]]`, app);

      expect(result).toContain('<img');
    });

    it('handles deep folder paths', () => {
      const path = 'a/b/c/d/image.png';
      const app = createMockApp(new Map([[path, `app://local/${path}`]]));
      const result = replaceImageEmbedsWithHTML(`![[${path}]]`, app);

      expect(result).toContain('<img');
    });
  });

  describe('error handling', () => {
    it('returns unchanged markdown when app is not initialized', () => {
      // @ts-expect-error - testing invalid input
      const result = replaceImageEmbedsWithHTML('![[image.png]]', null);

      expect(result).toBe('![[image.png]]');
    });

    it('returns unchanged markdown when vault is missing', () => {
      const app = { metadataCache: {} } as unknown as App;
      const result = replaceImageEmbedsWithHTML('![[image.png]]', app);

      expect(result).toBe('![[image.png]]');
    });

    it('returns unchanged markdown when metadataCache is missing', () => {
      const app = { vault: {} } as unknown as App;
      const result = replaceImageEmbedsWithHTML('![[image.png]]', app);

      expect(result).toBe('![[image.png]]');
    });

    it('returns fallback when getResourcePath throws', () => {
      const mockFile = { path: 'test.png', basename: 'test' } as TFile;
      const app = {
        vault: {
          getAbstractFileByPath: () => mockFile,
          getResourcePath: () => {
            throw new Error('Resource path failed');
          },
        },
        metadataCache: {
          getFirstLinkpathDest: () => null,
        },
      } as unknown as App;

      const result = replaceImageEmbedsWithHTML('![[test.png]]', app);

      expect(result).toContain('class="claudian-embedded-image-fallback"');
    });
  });

  describe('regular wikilinks (should NOT match)', () => {
    it('does not replace regular wikilink', () => {
      const app = createMockApp();
      const result = replaceImageEmbedsWithHTML('[[note.md]]', app);

      expect(result).toBe('[[note.md]]');
      expect(result).not.toContain('<img');
    });

    it('processes image embed but not file link', () => {
      const app = createMockApp(new Map([['image.png', 'app://local/image.png']]));
      const result = replaceImageEmbedsWithHTML('[[note.md]] and ![[image.png]]', app);

      expect(result).toContain('[[note.md]]');
      expect(result).toContain('<img');
    });
  });
});
