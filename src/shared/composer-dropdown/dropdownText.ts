import { findQueryMatch } from './queryMatch';
import type { ComposerDropdownValueItem, ComposerTextMatch } from './types';

type DropdownText = Pick<ComposerDropdownValueItem, 'label' | 'labelMatch' | 'labelNote' | 'detail' | 'detailMatch'>;

export interface DropdownTextElements {
  readonly labelEl: HTMLElement;
  /** Bidi-isolated text inside the detail line, so the line can clip at its start without reordering it. */
  readonly detailEl: HTMLElement | null;
}

export function vaultFileIcon(name: string): string {
  if (/\.(md|markdown|txt|rtf|docx?)$/i.test(name)) return 'file-text';
  if (/\.canvas$/i.test(name)) return 'layout-dashboard';
  if (/\.base$/i.test(name)) return 'database';
  if (/\.pdf$/i.test(name)) return 'book-open';
  if (/\.(png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i.test(name)) return 'image';
  if (/\.(mp3|m4a|wav|ogg|flac|aac|opus|3gp)$/i.test(name)) return 'music';
  if (/\.(mp4|webm|mov|mkv|m4v|ogv)$/i.test(name)) return 'video';
  if (/\.(csv|tsv|xlsx?|ods)$/i.test(name)) return 'table';
  if (/\.(html?|css|[jt]sx?|json|ya?ml|xml|py|sh)$/i.test(name)) return 'file-code';
  return 'file';
}

/**
 * The parent folder is secondary text so a long one cannot push the entry's own name out of a narrow menu.
 * The query is marked in the name when it matches there, otherwise wherever it falls in the path.
 */
export function vaultRowText(path: string, query: string, folder: boolean): DropdownText & { ariaLabel: string } {
  const separator = path.lastIndexOf('/');
  const nameStart = separator + 1;
  const ariaLabel = folder ? `${path}/` : path;
  const label = ariaLabel.slice(nameStart);
  const nameMatch = findQueryMatch(label, query);
  if (separator < 0) return { ariaLabel, label, labelMatch: nameMatch };
  const detail = path.slice(0, separator);
  const pathMatch = nameMatch ? undefined : findQueryMatch(path, query);
  if (!pathMatch) return { ariaLabel, label, labelMatch: nameMatch, detail };
  return {
    ariaLabel,
    label,
    labelMatch: pathMatch.end > nameStart ? { start: 0, end: pathMatch.end - nameStart } : undefined,
    detail,
    detailMatch: { start: pathMatch.start, end: Math.min(pathMatch.end, separator) },
  };
}

/** Builds through the parent so rows in a pop-out window own their nodes. */
function appendMarkedText(parent: HTMLElement, text: string, match: ComposerTextMatch | undefined, wrapPath = false): void {
  function append(target: HTMLElement, part: string): void {
    if (!part) return;
    if (!wrapPath) {
      target.appendText(part);
      return;
    }
    // Prefer a break after a slash without changing the path or the query's character offsets.
    for (const segment of part.split(/(?<=\/)/)) {
      target.appendText(segment);
      if (segment.endsWith('/')) target.createEl('wbr');
    }
  }

  if (!match || match.end <= match.start) {
    append(parent, text);
    return;
  }
  append(parent, text.slice(0, match.start));
  append(parent.createSpan({ cls: 'claudian-composer-dropdown-match' }), text.slice(match.start, match.end));
  append(parent, text.slice(match.end));
}

export function createDropdownText(parent: HTMLElement, detail?: string): DropdownTextElements {
  const copyEl = parent.createDiv({ cls: 'claudian-composer-dropdown-copy' });
  return {
    labelEl: copyEl.createDiv({ cls: 'claudian-composer-dropdown-label' }),
    detailEl: detail ? copyEl.createDiv({ cls: 'claudian-composer-dropdown-detail' }).createEl('bdi') : null,
  };
}

export function renderDropdownText(row: DropdownTextElements, item: DropdownText, wrapPath: boolean): void {
  if (item.labelMatch || item.labelNote) {
    row.labelEl.empty();
    appendMarkedText(row.labelEl, item.label, item.labelMatch);
    if (item.labelNote) {
      row.labelEl.appendText(' ');
      const noteEl = row.labelEl.createSpan({ cls: 'claudian-composer-dropdown-label-note' });
      noteEl.appendText('(');
      appendMarkedText(noteEl, item.labelNote.text, item.labelNote.match);
      noteEl.appendText(')');
    }
  } else {
    row.labelEl.textContent = item.label;
  }
  if (row.detailEl) {
    row.detailEl.empty();
    appendMarkedText(row.detailEl, item.detail ?? '', item.detailMatch, wrapPath);
  }
}
