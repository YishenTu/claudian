/**
 * Claudian - Image Embed Utilities
 *
 * Replaces Obsidian image embeds ![[image.png]] with HTML <img> tags
 * before MarkdownRenderer processes the content.
 *
 * Note: This is display-only - the agent still receives the wikilink text.
 */

import type { App, TFile } from 'obsidian';

import { attachmentPath } from './AttachmentFolder';
import { escapeHTML } from './html';
import { transformMarkdownSegments } from './markdownSegments';
import { getVaultFileByPath } from './obsidianCompat';

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
]);

const IMAGE_EMBED_PATTERN = /!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;

interface ReplaceImageEmbedsOptions {
  sourcePath?: string;
}

function isImagePath(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase();
  return ext ? IMAGE_EXTENSIONS.has(ext) : false;
}

function resolveImageFile(
  app: App,
  imagePath: string,
  sourcePath: string,
  getFolder: () => string
): TFile | null {
  // With a note context, resolve the embed through Obsidian's note-relative
  // link resolution before the attachment folder fallback.
  if (sourcePath) {
    const resolved = app.metadataCache.getFirstLinkpathDest(imagePath, sourcePath);
    if (resolved) return resolved;
  }

  let file = getVaultFileByPath(app, imagePath);
  if (file) return file;

  const folder = getFolder();
  if (folder) {
    file = getVaultFileByPath(app, `${folder}/${imagePath}`);
    if (file) return file;
  }

  if (sourcePath) {
    return null;
  }

  return app.metadataCache.getFirstLinkpathDest(imagePath, sourcePath);
}


const DIMENSIONS_PATTERN = /^(\d+)(?:x(\d+))?$/;

/** Supports formats: "100" (width only) or "100x200" (width x height) */
function buildStyleAttribute(altText: string | undefined): string {
  if (!altText) return '';

  const dimMatch = altText.match(DIMENSIONS_PATTERN);
  if (!dimMatch) return '';

  const width = dimMatch[1];
  const height = dimMatch[2];

  if (height) {
    return ` style="width: ${width}px; height: ${height}px;"`;
  }
  return ` style="width: ${width}px;"`;
}

function createImageHTML(
  app: App,
  file: TFile,
  altText: string | undefined
): string {
  const src = app.vault.getResourcePath(file);
  // A size spec is not a description, so the file name stays the image's accessible name.
  const alt = escapeHTML(altText && !DIMENSIONS_PATTERN.test(altText) ? altText : file.basename);
  const style = buildStyleAttribute(altText);

  // Not lazy: Obsidian's render waits for every incomplete image, and a lazy image that is hidden,
  // detached or far offscreen can stay deferred indefinitely and block the reply's render.
  return `<span class="claudian-embedded-image"><img src="${escapeHTML(src)}" alt="${alt}"${style}></span>`;
}

function createFallbackHTML(wikilink: string): string {
  return `<span class="claudian-embedded-image-fallback">${escapeHTML(wikilink)}</span>`;
}

/**
 * Call before MarkdownRenderer.render().
 * Non-image embeds (e.g., ![[note.md]]) pass through unchanged.
 */
export function replaceImageEmbedsWithHTML(
  markdown: string,
  app: App,
  { sourcePath = '' }: ReplaceImageEmbedsOptions = {}
): string {
  if (!markdown.includes('![[') || !app?.vault || !app?.metadataCache) {
    return markdown;
  }

  // A missing folder can require scanning the vault. Cache even an empty result for this render.
  let folder: string | undefined;
  const getFolder = () => {
    folder ??= attachmentPath(app.vault, sourcePath) ?? '';
    return folder;
  };

  // Reset lastIndex to avoid issues with global regex
  IMAGE_EMBED_PATTERN.lastIndex = 0;

  return transformMarkdownSegments(markdown, {
    wikilink: (wikilink, { embedded }) => {
      if (!embedded) {
        return wikilink;
      }

      return wikilink.replace(
        IMAGE_EMBED_PATTERN,
        (match, imagePath: string, altText: string | undefined) => {
          try {
            if (!isImagePath(imagePath)) {
              return match;
            }

            const file = resolveImageFile(app, imagePath, sourcePath, getFolder);
            if (!file) {
              return createFallbackHTML(match);
            }

            return createImageHTML(app, file, altText);
          } catch {
            return createFallbackHTML(match);
          }
        }
      );
    },
  });
}
