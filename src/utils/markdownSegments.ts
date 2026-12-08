/**
 * Shared Obsidian-flavored Markdown segmentation for targeted source transforms.
 * Code, math, links, and raw HTML boundaries are owned here so consumers do not
 * maintain competing parsers or depend on internal segment state.
 */

import { parser } from '@lezer/markdown';

interface ProtectedBlock {
  end: number;
  infoStart?: number;
  /** Whether a fenced block has its closing fence; indented code and definitions omit it. */
  closed?: boolean;
}

/** The block parser owns code and reference-definition boundaries, including container endings. */
function getProtectedBlocks(
  markdown: string,
  literalLinks: Array<{ from: number; to: number }>,
  preserveLiterals: boolean,
  imageRanges?: Array<{ from: number; to: number }>,
): Map<number, ProtectedBlock> {
  const blocks = new Map<number, ProtectedBlock>();
  parser.parse(markdown).iterate({
    enter(node) {
      if (node.name === 'Link' || node.name === 'Image') {
        if (node.name === 'Image' && imageRanges) {
          imageRanges.push({ from: node.from, to: node.to });
        }
        if (preserveLiterals) {
          literalLinks.push({ from: node.from, to: node.to });
        } else {
          for (const name of ['URL', 'LinkTitle']) {
            const part = node.node.getChild(name);
            if (part) literalLinks.push({ from: part.from, to: part.to });
          }
        }
        return false;
      }
      if (node.name !== 'FencedCode' && node.name !== 'CodeBlock' && node.name !== 'LinkReference') return;
      const marker = node.name === 'FencedCode' ? node.node.getChild('CodeMark') : null;
      // An empty block can start at the newline ending its line; key it by that line.
      const lineStart = markdown.lastIndexOf('\n', node.from - 1) + 1;
      let end = node.to;
      if (markdown.startsWith('\r\n', end)) end += 2;
      else if (markdown[end] === '\n') end += 1;
      blocks.set(lineStart, marker
        ? { end, infoStart: marker.to - lineStart, closed: node.node.getChildren('CodeMark').length > 1 }
        : { end });
      return false;
    },
  });
  return blocks;
}

type ContainerToken =
  | { type: 'blockquote' }
  | { type: 'list'; indent: number };

interface ParagraphContext {
  blockquoteDepth: number;
  listIndents: number[];
  containers: ContainerToken[];
}

interface InlineScan {
  codeBlocks: ReadonlyMap<number, ProtectedBlock>;
  /** Start offsets of maximal backtick runs, by run length. */
  backtickRuns?: Map<number, number[]>;
  dollarClosers?: Map<number, number[]>;
  paragraphEnds: Map<string, { start: number; end: number }>;
  /** The latest open tag found unclosed, so later tags it already scanned past fail without rescanning. */
  unclosedTag?: UnclosedTagScan;
}

/** Characters of blockquote and list markers and their indentation, which may precede a block's start. */
const CONTAINER_PREFIX_CHARS = new Set([' ', '\t', '>', '-', '*', '+', '.', ')', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);

interface UnclosedTagScan {
  /** Where the scan began, after the tag name, and the limit it reached without finding the tag's `>`. */
  readonly from: number;
  readonly end: number;
  /** Ascending offsets where its attribute quotes opened and closed; an odd count before an offset means quoted. */
  readonly quoteBounds: number[];
}

/** Whether `scan` passed `offset` outside quotes, where a scan beginning there would read just what it read. */
function scannedUnquoted(scan: UnclosedTagScan, offset: number): boolean {
  if (offset <= scan.from) return false;
  let low = 0;
  let high = scan.quoteBounds.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (scan.quoteBounds[middle] < offset) low = middle + 1;
    else high = middle;
  }
  return low % 2 === 0;
}

type ActiveListContext = Pick<ParagraphContext, 'blockquoteDepth' | 'listIndents'>;

export interface MarkdownMathMetadata {
  display: boolean;
  blockquoteDepth: number;
  listIndent: number;
}

interface MarkdownSegment {
  text: string;
  transformable: boolean;
  fence?: MarkdownFenceOpening;
  rawHtml?: boolean;
  sealed?: boolean;
  wikilink?: MarkdownWikilink;
  math?: MarkdownMathMetadata;
}

export interface MarkdownFenceOpening {
  info: string;
  infoStart: number;
  /** False while the fence is still open at the end of the document, as in a streaming reply. */
  closed: boolean;
}

export interface MarkdownWikilink {
  embedded: boolean;
}

interface InlineContinuation {
  codeRunLength?: number;
  htmlEnd?: number;
  mathRunLength?: number;
}

const RAW_HTML_TAG_PATTERN = /^ {0,3}<(pre|script|style|textarea)(?=[\t >]|$)/i;
const HTML_BLOCK_TAG_PATTERN = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\t />]|$)/i;

function parseContainerPrefix(line: string): {
  content: string;
  containers: ContainerToken[];
} {
  let content = line;
  const containers: ContainerToken[] = [];
  while (content) {
    const quoteMatch = content.match(/^ {0,3}>[ \t]?/);
    if (quoteMatch) {
      content = content.slice(quoteMatch[0].length);
      containers.push({ type: 'blockquote' });
      continue;
    }

    const listMatch = content.match(/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/);
    if (listMatch) {
      content = content.slice(listMatch[0].length);
      containers.push({ type: 'list', indent: listMatch[0].length });
      continue;
    }

    break;
  }
  return { content, containers };
}

function parseBlockQuotePrefix(line: string): {
  content: string;
  depth: number;
} {
  let content = line;
  let depth = 0;
  let quoteMatch = content.match(/^ {0,3}>[ \t]?/);
  while (quoteMatch) {
    content = content.slice(quoteMatch[0].length);
    depth += 1;
    quoteMatch = content.match(/^ {0,3}>[ \t]?/);
  }
  return { content, depth };
}

function parseListPrefix(line: string): {
  content: string;
  indents: number[];
} {
  let content = line;
  const indents: number[] = [];
  let listMatch = content.match(/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/);
  while (listMatch) {
    content = content.slice(listMatch[0].length);
    indents.push(listMatch[0].length);
    listMatch = content.match(/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/);
  }
  return { content, indents };
}

function consumeListContinuation(line: string, indents: number[]): string | null {
  let content = line;
  for (const indent of indents) {
    const leadingSpaces = content.match(/^ */)?.[0].length ?? 0;
    if (leadingSpaces < indent) {
      return null;
    }
    content = content.slice(indent);
  }
  return content;
}

function startsNonParagraphBlock(content: string): boolean {
  return /^ {0,3}#{1,6}(?:[ \t]+|$)/.test(content)
    || /^ {0,3}(?:=+|-+)[ \t]*$/.test(content)
    || /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(content);
}

function startsInterruptingHTMLBlock(content: string): boolean {
  return RAW_HTML_TAG_PATTERN.test(content)
    || HTML_BLOCK_TAG_PATTERN.test(content)
    || /^ {0,3}(?:<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/.test(content);
}

function readBacktickRun(text: string, index: number): number {
  let length = 0;
  while (text[index + length] === '`') {
    length += 1;
  }
  return length;
}

function readDollarRun(text: string, index: number): number {
  let length = 0;
  while (text[index + length] === '$') {
    length += 1;
  }
  return length;
}

function canOpenInlineMath(text: string, index: number): boolean {
  return !!text[index + 1] && !/\s/.test(text[index + 1]);
}

function canCloseInlineMath(text: string, index: number): boolean {
  return !!text[index - 1]
    && !/\s/.test(text[index - 1])
    && (!text[index + 1] || !/\d/.test(text[index + 1]));
}

export function isBackslashEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function appendSegment(
  segments: MarkdownSegment[],
  text: string,
  transformable: boolean,
  rawHtml = false,
): void {
  if (!text) {
    return;
  }

  const previous = segments[segments.length - 1];
  if (
    previous?.transformable === transformable
    && previous.rawHtml === rawHtml
    && !previous.math
    && !previous.sealed
  ) {
    previous.text += text;
  } else {
    segments.push({ text, transformable, rawHtml });
  }
}

function appendMathSegment(
  segments: MarkdownSegment[],
  text: string,
  transformable: boolean,
  math: MarkdownMathMetadata,
  closed: boolean,
): void {
  const previous = segments[segments.length - 1];
  if (previous?.math && !previous.sealed) {
    previous.text += text;
    if (closed) previous.sealed = true;
    return;
  }
  segments.push({ text, transformable, math, sealed: closed });
}

function sumListIndent(indents: readonly number[]): number {
  let total = 0;
  for (const indent of indents) total += indent;
  return total;
}

function appendFenceOpeningSegment(
  segments: MarkdownSegment[],
  line: string,
  lineWithoutNewline: string,
  infoStart: number,
  closed: boolean,
): void {
  segments.push({
    text: line,
    transformable: false,
    fence: {
      info: lineWithoutNewline.slice(infoStart),
      infoStart,
      closed,
    },
    sealed: true,
  });
}

function appendWikilinkSegment(
  segments: MarkdownSegment[],
  text: string,
  embedded: boolean,
): void {
  segments.push({
    text,
    transformable: false,
    wikilink: { embedded },
  });
}

function sealLastSegment(segments: MarkdownSegment[]): void {
  const previous = segments[segments.length - 1];
  if (previous) {
    previous.sealed = true;
  }
}

function findMatchingBacktickRun(
  line: string,
  start: number,
  runLength: number,
): number | null {
  for (let index = start + runLength; index < line.length; index += 1) {
    if (line[index] !== '`') {
      continue;
    }

    const candidateLength = readBacktickRun(line, index);
    if (candidateLength === runLength) {
      return index + runLength - 1;
    }
    index += candidateLength - 1;
  }
  return null;
}

function findMatchingDollarRun(
  text: string,
  start: number,
  runLength: number,
  end = text.length,
): number | null {
  if (
    runLength === 1
    && start >= 0
    && !canOpenInlineMath(text, start)
  ) {
    return null;
  }

  for (let index = start + runLength; index < end; index += 1) {
    if (text[index] !== '$' || isBackslashEscaped(text, index)) {
      continue;
    }

    const candidateLength = readDollarRun(text, index);
    const hasValidInlineBoundary = runLength !== 1 || canCloseInlineMath(text, index);
    if (candidateLength === runLength && hasValidInlineBoundary) {
      return index + runLength - 1;
    }
    index += candidateLength - 1;
  }
  return null;
}

/** First offset in sorted `offsets` at or after `from`. */
function firstOffsetFrom(offsets: readonly number[], from: number): number | undefined {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] < from) low = middle + 1;
    else high = middle;
  }
  return offsets[low];
}

/** Index backtick runs once, so unmatched code openers do not rescan their paragraph. */
function findIndexedBacktickEnd(markdown: string, start: number, runLength: number, end: number, scan: InlineScan): number | null {
  if (!scan.backtickRuns) {
    scan.backtickRuns = new Map();
    for (let index = markdown.indexOf('`'); index !== -1;) {
      const length = readBacktickRun(markdown, index);
      let runs = scan.backtickRuns.get(length);
      if (!runs) scan.backtickRuns.set(length, runs = []);
      runs.push(index);
      index = markdown.indexOf('`', index + length);
    }
  }
  const closer = firstOffsetFrom(scan.backtickRuns.get(runLength) ?? [], start + runLength);
  return closer !== undefined && closer < end ? closer + runLength - 1 : null;
}

/** Index closing runs once, so unmatched currency dollars do not rescan the suffix. */
function findIndexedDollarEnd(markdown: string, start: number, runLength: number, scan: InlineScan): number | null {
  if (runLength === 1 && !canOpenInlineMath(markdown, start)) return null;
  if (!scan.dollarClosers) {
    scan.dollarClosers = new Map([[1, []], [2, []]]);
    for (let index = markdown.indexOf('$'); index !== -1;) {
      if (isBackslashEscaped(markdown, index)) {
        index = markdown.indexOf('$', index + 1);
        continue;
      }
      const length = readDollarRun(markdown, index);
      if (length === 2 || length === 1 && canCloseInlineMath(markdown, index)) {
        scan.dollarClosers.get(length)!.push(index);
      }
      index = markdown.indexOf('$', index + length);
    }
  }
  const closer = firstOffsetFrom(scan.dollarClosers.get(runLength)!, start + runLength);
  return closer === undefined ? null : closer + runLength - 1;
}

function getParagraphContinuationContent(
  line: string,
  context: ParagraphContext,
): string | null {
  let content = line;
  for (const container of context.containers) {
    if (container.type === 'blockquote') {
      const quoteMatch = content.match(/^ {0,3}>[ \t]?/);
      if (!quoteMatch) {
        return null;
      }
      content = content.slice(quoteMatch[0].length);
      continue;
    }

    const indentation = content.match(/^ */)?.[0].length ?? 0;
    if (indentation < container.indent) {
      return null;
    }
    content = content.slice(container.indent);
  }

  return parseContainerPrefix(content).containers.length > 0 ? null : content;
}

function findInlineBlockEnd(
  markdown: string,
  start: number,
  context: ParagraphContext,
  scan: InlineScan,
): number {
  const key = context.containers.map(container => container.type === 'blockquote' ? '>' : container.indent).join(',');
  const cached = scan.paragraphEnds.get(key);
  if (cached && cached.start <= start && start <= cached.end) return cached.end;
  let lineEnd = markdown.indexOf('\n', start);
  while (lineEnd !== -1) {
    const nextLineStart = lineEnd + 1;
    const nextLineEnd = markdown.indexOf('\n', nextLineStart);
    const nextLine = markdown.slice(
      nextLineStart,
      nextLineEnd === -1 ? markdown.length : nextLineEnd,
    );
    // A line without its containers' markers still continues the paragraph lazily unless it starts a container.
    const blockContent = getParagraphContinuationContent(nextLine, context)
      ?? (parseContainerPrefix(nextLine).containers.length === 0 ? nextLine : null);
    if (
      blockContent === null
      || /^[ \t\r]*$/.test(blockContent)
      || scan.codeBlocks.has(nextLineStart)
      || startsNonParagraphBlock(blockContent)
      || startsInterruptingHTMLBlock(blockContent)
    ) {
      scan.paragraphEnds.set(key, { start, end: lineEnd });
      return lineEnd;
    }
    lineEnd = nextLineEnd;
  }
  scan.paragraphEnds.set(key, { start, end: markdown.length });
  return markdown.length;
}

function findWikilinkEnd(line: string, start: number): number | null {
  if (!line.startsWith('[[', start) || isBackslashEscaped(line, start)) {
    return null;
  }

  const closingStart = line.indexOf(']]', start + 2);
  return closingStart === -1 ? null : closingStart + 1;
}

function findLinkDestinationEnd(line: string, start: number): number | null {
  if (line[start] !== '(') {
    return null;
  }

  let depth = 0;
  let quote: '"' | "'" | null = null;
  let inAngleDestination = false;
  let destinationStart = start + 1;
  while (line[destinationStart] === ' ' || line[destinationStart] === '\t') destinationStart += 1;
  for (let index = start; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\' && line[index + 1]) {
      index += 1;
    } else if (inAngleDestination) {
      if (char === '>') inAngleDestination = false;
    } else if (index === destinationStart && char === '<') {
      inAngleDestination = true;
    } else if (quote) {
      if (char === quote) {
        quote = null;
      }
    } else if ((char === '"' || char === "'") && /\s/.test(line[index - 1] ?? '')) {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    } else if (char === '\n') {
      return null;
    }
  }
  return null;
}

function findAutolinkEnd(line: string, start: number): number | null {
  const end = line.indexOf('>', start + 1);
  if (end === -1) {
    return null;
  }

  const destination = line.slice(start + 1, end);
  if (!destination || /[\s<>]/.test(destination)) {
    return null;
  }

  const uri = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:/.test(destination);
  const email = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(destination);
  return uri || email ? end : null;
}

function isAtHTMLBlockStart(markdown: string, start: number): boolean {
  // Only container markers and indentation may precede it on its line; prose fails on the character before it.
  let lineStart = start;
  while (lineStart > 0 && markdown[lineStart - 1] !== '\n') {
    if (!CONTAINER_PREFIX_CHARS.has(markdown[lineStart - 1])) return false;
    lineStart -= 1;
  }
  return /^[ \t]*$/.test(parseContainerPrefix(markdown.slice(lineStart, start)).content);
}

/**
 * Finds where raw HTML opened at `start` ends. An open tag inside a paragraph cannot run past `end`, the
 * paragraph's end; one starting an HTML block runs to the block's end, its next blank line.
 */
function findHTMLEnd(line: string, start: number, end = line.length, scan?: InlineScan): number | null {
  const specialTerminators: Array<[string, string]> = [
    ['<!--', '-->'],
    ['<![CDATA[', ']]>'],
    ['<?', '?>'],
  ];
  for (const [opener, closer] of specialTerminators) {
    if (line.startsWith(opener, start)) {
      const end = line.indexOf(closer, start + opener.length);
      if (end !== -1) {
        return end + closer.length - 1;
      }
      return isAtHTMLBlockStart(line, start) ? line.length - 1 : null;
    }
  }

  if (line.startsWith('<!', start) && /[A-Za-z]/.test(line[start + 2] ?? '')) {
    const close = line.indexOf('>', start + 3);
    if (close !== -1) {
      return close;
    }
    return isAtHTMLBlockStart(line, start) ? line.length - 1 : null;
  }

  let index = start + 1;
  if (line[index] === '/') {
    index += 1;
  }
  if (!/[A-Za-z]/.test(line[index] ?? '')) {
    return null;
  }
  while (/[\w-]/.test(line[index] ?? '')) index += 1;
  if (!/[\s/>]/.test(line[index] ?? '')) {
    return null;
  }

  const limit = isAtHTMLBlockStart(line, start) ? findBlankLine(line, start) : end;
  // An unclosed tag earlier in the same span read on through this one: from here both scans read the same text.
  const earlier = scan?.unclosedTag;
  if (earlier && earlier.end === limit && scannedUnquoted(earlier, start)) return null;
  const from = index;
  const quoteBounds: number[] = [];
  let quote: '"' | "'" | null = null;
  for (; index < limit; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) {
        quote = null;
        quoteBounds.push(index);
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      quoteBounds.push(index);
    } else if (char === '>') {
      return index;
    }
  }
  if (scan) scan.unclosedTag = { from, end: limit, quoteBounds };
  return null;
}

function findBlankLine(markdown: string, start: number): number {
  const pattern = /\n[\t ]*\r?\n/g;
  pattern.lastIndex = start;
  return pattern.exec(markdown)?.index ?? markdown.length;
}

function splitInlineMarkdown(
  markdown: string,
  line: string,
  lineStart: number,
  context: ParagraphContext,
  segments: MarkdownSegment[],
  scan: InlineScan,
  preserveLiterals: boolean,
): InlineContinuation {
  let segmentStart = 0;
  let bracketDepth = 0;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];

    if (char === '`' && !isBackslashEscaped(line, index)) {
      const runLength = readBacktickRun(line, index);
      const end = findMatchingBacktickRun(line, index, runLength);
      if (end !== null) {
        appendSegment(segments, line.slice(segmentStart, index), true);
        appendSegment(segments, line.slice(index, end + 1), false);
        segmentStart = end + 1;
        index = end;
      } else {
        const inlineBlockEnd = findInlineBlockEnd(markdown, lineStart + index, context, scan);
        const sourceEnd = findIndexedBacktickEnd(markdown, lineStart + index, runLength, inlineBlockEnd, scan);
        if (sourceEnd !== null && sourceEnd >= lineStart + line.length) {
          appendSegment(segments, line.slice(segmentStart, index), true);
          appendSegment(segments, line.slice(index), false);
          return { codeRunLength: runLength };
        }
        index += runLength - 1;
      }
      continue;
    }

    if (char === '$' && !isBackslashEscaped(line, index)) {
      const runLength = readDollarRun(line, index);
      if (runLength <= 2) {
        const sourceEnd = findIndexedDollarEnd(markdown, lineStart + index, runLength, scan);
        const mathMetadata: MarkdownMathMetadata = {
          display: runLength === 2,
          blockquoteDepth: context.blockquoteDepth,
          listIndent: sumListIndent(context.listIndents),
        };
        if (sourceEnd !== null && sourceEnd < lineStart + line.length) {
          const end = sourceEnd - lineStart;
          appendSegment(segments, line.slice(segmentStart, index), true);
          appendMathSegment(segments, line.slice(index, end + 1), !preserveLiterals, mathMetadata, true);
          segmentStart = end + 1;
          index = end;
        } else {
          const mathEnd = runLength === 1
            ? findInlineBlockEnd(markdown, lineStart + index, context, scan)
            : markdown.length;
          if (sourceEnd !== null && sourceEnd - runLength + 1 < mathEnd) {
            appendSegment(segments, line.slice(segmentStart, index), true);
            appendMathSegment(segments, line.slice(index), !preserveLiterals, mathMetadata, false);
            return { mathRunLength: runLength };
          }
          index += runLength - 1;
        }
        continue;
      }
      index += runLength - 1;
      continue;
    }

    const embeddedWikilink = char === '!' && !isBackslashEscaped(line, index) && line.startsWith('![[', index);
    if (embeddedWikilink || char === '[') {
      const wikilinkStart = embeddedWikilink ? index + 1 : index;
      const wikilinkEnd = findWikilinkEnd(line, wikilinkStart);
      if (wikilinkEnd !== null) {
        appendSegment(segments, line.slice(segmentStart, index), true);
        appendWikilinkSegment(
          segments,
          line.slice(index, wikilinkEnd + 1),
          embeddedWikilink,
        );
        segmentStart = wikilinkEnd + 1;
        index = wikilinkEnd;
      } else if (char === '[' && !isBackslashEscaped(line, index)) {
        bracketDepth += 1;
      }
      continue;
    }

    if (char === ']' && !isBackslashEscaped(line, index) && bracketDepth > 0) {
      bracketDepth -= 1;
      if (line[index + 1] === '(') {
        const destinationEnd = findLinkDestinationEnd(line, index + 1);
        if (destinationEnd !== null) {
          appendSegment(segments, line.slice(segmentStart, index + 1), true);
          appendSegment(segments, line.slice(index + 1, destinationEnd + 1), false);
          segmentStart = destinationEnd + 1;
          index = destinationEnd;
        }
      }
      continue;
    }

    if (char === '<' && !isBackslashEscaped(line, index)) {
      const autolinkEnd = findAutolinkEnd(line, index);
      if (autolinkEnd !== null) {
        appendSegment(segments, line.slice(segmentStart, index), true);
        appendSegment(segments, line.slice(index, autolinkEnd + 1), false);
        segmentStart = autolinkEnd + 1;
        index = autolinkEnd;
        continue;
      }

      const sourceHtmlEnd = findHTMLEnd(
        markdown,
        lineStart + index,
        findInlineBlockEnd(markdown, lineStart + index, context, scan),
        scan,
      );
      const htmlEnd = sourceHtmlEnd === null ? null : sourceHtmlEnd - lineStart;
      if (htmlEnd !== null) {
        appendSegment(segments, line.slice(segmentStart, index), true);
        if (htmlEnd >= line.length) {
          appendSegment(segments, line.slice(index), false, true);
          return { htmlEnd: sourceHtmlEnd ?? undefined };
        }
        appendSegment(segments, line.slice(index, htmlEnd + 1), false, true);
        segmentStart = htmlEnd + 1;
        index = htmlEnd;
      }
    }
  }

  appendSegment(segments, line.slice(segmentStart), true);
  return {};
}

function splitMarkdown(
  markdown: string,
  literalLinks: Array<{ from: number; to: number }>,
  preserveLiterals: boolean,
  imageRanges?: Array<{ from: number; to: number }>,
): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  const codeBlocks = getProtectedBlocks(markdown, literalLinks, preserveLiterals, imageRanges);
  const scan: InlineScan = { codeBlocks, paragraphEnds: new Map() };
  let rawHtmlTag: string | null = null;
  let inlineCodeRunLength: number | null = null;
  let inlineHtmlEnd: number | null = null;
  let inlineMathRunLength: number | null = null;
  let paragraphContext: ParagraphContext | null = null;
  let activeListContext: ActiveListContext | null = null;
  let lineStart = 0;

  while (lineStart < markdown.length) {
    const newlineIndex = markdown.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex + 1;
    const line = markdown.slice(lineStart, lineEnd);
    const lineWithoutNewline = line.replace(/\r?\n$/, '');
    const codeBlock = codeBlocks.get(lineStart);
    // HTML continuation guesses cannot absorb blocks recognized by the parser.
    if (codeBlock) {
      inlineHtmlEnd = null;
      rawHtmlTag = null;
    }

    if (inlineCodeRunLength !== null) {
      const codeEnd = findMatchingBacktickRun(line, -inlineCodeRunLength, inlineCodeRunLength);
      if (codeEnd === null) {
        appendSegment(segments, line, false);
      } else {
        appendSegment(segments, line.slice(0, codeEnd + 1), false);
        const remainder = line.slice(codeEnd + 1);
        const continuation = splitInlineMarkdown(
          markdown,
          remainder,
          lineStart + codeEnd + 1,
          paragraphContext ?? { blockquoteDepth: 0, listIndents: [], containers: [] },
          segments,
          scan,
          preserveLiterals,
        );
        inlineCodeRunLength = continuation.codeRunLength ?? null;
        inlineHtmlEnd = continuation.htmlEnd ?? null;
        inlineMathRunLength = continuation.mathRunLength ?? null;
      }
      lineStart = lineEnd;
      continue;
    }

    if (inlineMathRunLength !== null) {
      const mathEnd = findMatchingDollarRun(line, -inlineMathRunLength, inlineMathRunLength);
      const continuationMeta: MarkdownMathMetadata = {
        display: inlineMathRunLength === 2,
        blockquoteDepth: paragraphContext?.blockquoteDepth ?? 0,
        listIndent: sumListIndent(paragraphContext?.listIndents ?? []),
      };
      if (mathEnd === null) {
        appendMathSegment(segments, line, !preserveLiterals, continuationMeta, false);
      } else {
        appendMathSegment(segments, line.slice(0, mathEnd + 1), !preserveLiterals, continuationMeta, true);
        const remainder = line.slice(mathEnd + 1);
        const continuation = splitInlineMarkdown(
          markdown,
          remainder,
          lineStart + mathEnd + 1,
          paragraphContext ?? { blockquoteDepth: 0, listIndents: [], containers: [] },
          segments,
          scan,
          preserveLiterals,
        );
        inlineCodeRunLength = continuation.codeRunLength ?? null;
        inlineHtmlEnd = continuation.htmlEnd ?? null;
        inlineMathRunLength = continuation.mathRunLength ?? null;
      }
      lineStart = lineEnd;
      continue;
    }

    if (inlineHtmlEnd !== null) {
      if (inlineHtmlEnd >= lineEnd) {
        appendSegment(segments, line, false, true);
      } else {
        const localEnd = inlineHtmlEnd - lineStart;
        appendSegment(segments, line.slice(0, localEnd + 1), false, true);
        const remainder = line.slice(localEnd + 1);
        const continuation = splitInlineMarkdown(
          markdown,
          remainder,
          lineStart + localEnd + 1,
          paragraphContext ?? { blockquoteDepth: 0, listIndents: [], containers: [] },
          segments,
          scan,
          preserveLiterals,
        );
        inlineCodeRunLength = continuation.codeRunLength ?? null;
        inlineHtmlEnd = continuation.htmlEnd ?? null;
        inlineMathRunLength = continuation.mathRunLength ?? null;
      }
      lineStart = lineEnd;
      continue;
    }

    if (rawHtmlTag) {
      appendSegment(segments, line, false, true);
      if (new RegExp(`<\\/${rawHtmlTag}>`, 'i').test(lineWithoutNewline)) {
        rawHtmlTag = null;
        sealLastSegment(segments);
      }
      lineStart = lineEnd;
      continue;
    }

    const blockQuote = parseBlockQuotePrefix(lineWithoutNewline);
    const listPrefix = parseListPrefix(blockQuote.content);
    let blockContent = listPrefix.content;
    let listIndents = listPrefix.indents;

    if (listIndents.length > 0) {
      activeListContext = {
        blockquoteDepth: blockQuote.depth,
        listIndents,
      };
    } else if (activeListContext?.blockquoteDepth === blockQuote.depth) {
      const continuation = consumeListContinuation(
        blockQuote.content,
        activeListContext.listIndents,
      );
      if (continuation !== null) {
        blockContent = continuation;
        listIndents = activeListContext.listIndents;
      } else if (!/^[ \t]*$/.test(blockQuote.content)) {
        activeListContext = null;
      }
    } else if (!/^[ \t]*$/.test(blockQuote.content)) {
      activeListContext = null;
    }

    const currentContext: ParagraphContext = {
      blockquoteDepth: blockQuote.depth,
      listIndents,
      containers: listIndents.length > 0 && listPrefix.indents.length === 0
        ? [
          ...Array.from(
            { length: blockQuote.depth },
            (): ContainerToken => ({ type: 'blockquote' }),
          ),
          ...listIndents.map(
            (indent): ContainerToken => ({ type: 'list', indent }),
          ),
        ]
        : parseContainerPrefix(lineWithoutNewline).containers,
    };

    if (/^[ \t]*$/.test(blockContent)) {
      paragraphContext = null;
      appendSegment(segments, line, true);
      sealLastSegment(segments);
      lineStart = lineEnd;
      continue;
    }

    if (codeBlock) {
      paragraphContext = null;
      if (codeBlock.infoStart === undefined) {
        appendSegment(segments, line, false);
      } else {
        appendFenceOpeningSegment(segments, line, lineWithoutNewline, codeBlock.infoStart, codeBlock.closed === true);
      }
      appendSegment(segments, markdown.slice(lineEnd, codeBlock.end), false);
      sealLastSegment(segments);
      lineStart = Math.max(codeBlock.end, lineEnd);
      continue;
    }

    const rawHtmlMatch = lineWithoutNewline.match(RAW_HTML_TAG_PATTERN);
    if (rawHtmlMatch) {
      paragraphContext = null;
      appendSegment(segments, line, false, true);
      const tag = rawHtmlMatch[1].toLowerCase();
      if (!new RegExp(`<\\/${tag}>`, 'i').test(lineWithoutNewline)) {
        rawHtmlTag = tag;
      } else {
        sealLastSegment(segments);
      }
      lineStart = lineEnd;
      continue;
    }

    const continuation = splitInlineMarkdown(
      markdown,
      line,
      lineStart,
      currentContext,
      segments,
      scan,
      preserveLiterals,
    );
    inlineCodeRunLength = continuation.codeRunLength ?? null;
    inlineHtmlEnd = continuation.htmlEnd ?? null;
    inlineMathRunLength = continuation.mathRunLength ?? null;
    paragraphContext = startsNonParagraphBlock(blockContent)
      || startsInterruptingHTMLBlock(blockContent)
      ? null
      : currentContext;
    lineStart = lineEnd;
  }

  return segments;
}

export interface MarkdownMathSegment {
  readonly text: string;
  readonly display: boolean;
  readonly blockquoteDepth: number;
  readonly listIndent: number;
  readonly inFootnote: boolean;
}

interface TextRange {
  readonly from: number;
  readonly to: number;
}

function overlapsAnyRange(from: number, to: number, ranges: readonly TextRange[]): boolean {
  for (const range of ranges) {
    if (range.from < to && from < range.to) return true;
  }
  return false;
}

function collectCommentRanges(
  segments: readonly MarkdownSegment[],
  excludedRanges: readonly TextRange[],
): TextRange[] {
  const markers: number[] = [];
  let offset = 0;
  for (const segment of segments) {
    const start = offset;
    offset += segment.text.length;
    if (!segment.transformable || segment.math || !segment.text.includes('%%')) continue;
    for (let index = segment.text.indexOf('%%'); index !== -1; index = segment.text.indexOf('%%', index + 2)) {
      if (isBackslashEscaped(segment.text, index)) continue;
      const absolute = start + index;
      if (overlapsAnyRange(absolute, absolute + 2, excludedRanges)) continue;
      markers.push(absolute);
    }
  }
  const ranges: TextRange[] = [];
  for (let index = 0; index + 1 < markers.length; index += 2) {
    ranges.push({ from: markers[index], to: markers[index + 1] + 2 });
  }
  return ranges;
}

const FOOTNOTE_DEF_START = /^ {0,3}\[\^[^\]\s]+\]:/;
const FOOTNOTE_INDENTED_LINE = /^(?: {2,}|\t)/;

function collectFootnoteRanges(
  markdown: string,
  segments: readonly MarkdownSegment[],
  excludedRanges: readonly TextRange[],
): TextRange[] {
  const ranges: TextRange[] = [];
  if (markdown.includes('[^')) {
    // Only lines whose start falls inside transformable prose can open a footnote definition.
    const proseRanges: TextRange[] = [];
    let offset = 0;
    for (const segment of segments) {
      const start = offset;
      offset += segment.text.length;
      if (segment.transformable && !segment.math) proseRanges.push({ from: start, to: offset });
    }
    let lineStart = 0;
    let activeStart: number | null = null;
    let lastContentEnd = 0;
    let sawBlank = false;
    while (lineStart < markdown.length) {
      const newlineIndex = markdown.indexOf('\n', lineStart);
      const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex + 1;
      const line = markdown.slice(lineStart, lineEnd).replace(/\r?\n$/, '');
      const isBlank = /^[ \t]*$/.test(line);
      const startsDef = FOOTNOTE_DEF_START.test(line)
        && overlapsAnyRange(lineStart, lineStart + 1, proseRanges)
        && !overlapsAnyRange(lineStart, lineStart + 1, excludedRanges);
      if (startsDef) {
        if (activeStart !== null) ranges.push({ from: activeStart, to: lastContentEnd });
        activeStart = lineStart;
        lastContentEnd = lineEnd;
        sawBlank = false;
      } else if (activeStart !== null) {
        if (isBlank) {
          sawBlank = true;
        } else if (!sawBlank || FOOTNOTE_INDENTED_LINE.test(line)) {
          lastContentEnd = lineEnd;
          sawBlank = false;
        } else {
          ranges.push({ from: activeStart, to: lastContentEnd });
          activeStart = null;
          sawBlank = false;
        }
      }
      lineStart = lineEnd;
    }
    if (activeStart !== null) ranges.push({ from: activeStart, to: lastContentEnd });
  }

  if (markdown.includes('^[')) {
    let openStart: number | null = null;
    let depth = 0;
    let offset = 0;
    for (const segment of segments) {
      const start = offset;
      offset += segment.text.length;
      if (!segment.transformable || segment.math) continue;
      for (let index = 0; index < segment.text.length; index += 1) {
        const absolute = start + index;
        if (overlapsAnyRange(absolute, absolute + 1, excludedRanges)) continue;
        const char = segment.text[index];
        if (openStart === null) {
          if (char === '^' && segment.text[index + 1] === '[' && !isBackslashEscaped(segment.text, index)) {
            openStart = absolute;
            depth = 1;
            index += 1;
          }
        } else if (char === '[' && !isBackslashEscaped(segment.text, index)) {
          depth += 1;
        } else if (char === ']' && !isBackslashEscaped(segment.text, index)) {
          depth -= 1;
          if (depth === 0) {
            ranges.push({ from: openStart, to: absolute + 1 });
            openStart = null;
          }
        }
      }
    }
  }
  return ranges;
}

/** Collects visible dollar-delimited math segments in source order, skipping code, URLs, images, and comments. */
export function collectMarkdownMathSegments(markdown: string): MarkdownMathSegment[] {
  if (!markdown.includes('$')) return [];
  const literalLinks: Array<{ from: number; to: number }> = [];
  const imageRanges: Array<{ from: number; to: number }> = [];
  const segments = splitMarkdown(markdown, literalLinks, false, imageRanges);
  const excluded: TextRange[] = [...literalLinks, ...imageRanges];
  if (markdown.includes('%%')) {
    excluded.push(...collectCommentRanges(segments, excluded));
  }
  const footnoteRanges = markdown.includes('[^') || markdown.includes('^[')
    ? collectFootnoteRanges(markdown, segments, excluded)
    : [];

  const result: MarkdownMathSegment[] = [];
  let offset = 0;
  for (const segment of segments) {
    const start = offset;
    offset += segment.text.length;
    if (!segment.math) continue;
    if (overlapsAnyRange(start, offset, excluded)) continue;
    result.push({
      text: segment.text,
      display: segment.math.display,
      blockquoteDepth: segment.math.blockquoteDepth,
      listIndent: segment.math.listIndent,
      inFootnote: footnoteRanges.length > 0 && overlapsAnyRange(start, offset, footnoteRanges),
    });
  }
  return result;
}

interface MarkdownTransforms {
  /** Keep recognized math and complete links literal while transforming surrounding prose. */
  preserveLiterals?: boolean;
  fence?: (opener: string, fence: MarkdownFenceOpening) => string;
  text?: (text: string) => string;
  rawHtml?: (text: string) => string;
  wikilink?: (wikilink: string, metadata: MarkdownWikilink) => string;
}

/** Applies targeted transforms while preserving protected Markdown syntax. */
export function transformMarkdownSegments(
  markdown: string,
  transforms: MarkdownTransforms,
): string {
  const literalLinks: Array<{ from: number; to: number }> = [];
  let offset = 0;
  let nextLink = 0;
  return splitMarkdown(markdown, literalLinks, transforms.preserveLiterals === true)
    .map(segment => {
      const start = offset;
      offset += segment.text.length;
      const { fence, wikilink, rawHtml, transformable } = segment;
      const transform = fence
        ? (text: string) => transforms.fence?.(text, fence) ?? text
        : wikilink
          ? (text: string) => transforms.wikilink?.(text, wikilink) ?? text
          : rawHtml ? transforms.rawHtml : transformable ? transforms.text : undefined;
      if (transform) {
        if (literalLinks.length === 0) return transform(segment.text);
        while (nextLink < literalLinks.length && literalLinks[nextLink].to <= start) nextLink++;
        let cursor = start;
        const parts: string[] = [];
        while (nextLink < literalLinks.length && literalLinks[nextLink].from < offset) {
          const link = literalLinks[nextLink];
          const before = markdown.slice(cursor, Math.max(cursor, link.from));
          parts.push(transform(before));
          const end = Math.min(offset, link.to);
          parts.push(markdown.slice(Math.max(cursor, link.from), end));
          cursor = end;
          if (link.to > offset) break;
          nextLink++;
        }
        const tail = markdown.slice(cursor, offset);
        parts.push(transform(tail));
        return parts.join('');
      }
      return segment.text;
    })
    .join('');
}

const CODE_BLOCK_NODES = new Set(['FencedCode', 'CodeBlock']);
const LIST_NODES = new Set(['BulletList', 'OrderedList']);
const BLANK_LINE_PATTERN = /\n[\t ]*\r?\n/;

interface SpanningDelimiters {
  math: boolean;
  /** LaTeX `\[ … \]` display math, which is normalized to `$$` only when rendered. */
  bracketMath: boolean;
  comment: boolean;
}

/** Tracks open display math and comment spans, which may cross blank lines. */
function toggleSpanningDelimiters(text: string, open: SpanningDelimiters): void {
  for (const match of text.matchAll(/\\[[\]]/g)) {
    if (!isBackslashEscaped(text, match.index)) open.bracketMath = match[0] === '\\[';
  }
  for (let index = text.indexOf('$$'); index !== -1; index = text.indexOf('$$', index)) {
    if (!isBackslashEscaped(text, index)) open.math = !open.math;
    index += readDollarRun(text, index);
  }
  for (let index = text.indexOf('%%'); index !== -1; index = text.indexOf('%%', index + 2)) {
    if (!isBackslashEscaped(text, index)) open.comment = !open.comment;
  }
}

/**
 * Returns the offset before which `markdown` (read from `from`, itself a settled boundary) holds
 * only top-level blocks that later text cannot change, or `from` when none are settled yet.
 *
 * A block settles once a following top-level block starts after a blank line. After a list, that
 * block's first line must be complete: a partial `1` could still become an item continuing the list.
 * Open fences, HTML blocks, and lists extend to the end in the block parse, so they never settle
 * early; display math and comments, which the parser does not know, must also be closed.
 * Link reference definitions and footnotes still reach across blocks; callers render those whole.
 */
export function findSettledBlockBoundary(markdown: string, from = 0): number {
  const tail = from === 0 ? markdown : markdown.slice(from);
  if (!BLANK_LINE_PATTERN.test(tail)) return from;

  let boundary = 0;
  let previousEnd = -1;
  let previousIsList = false;
  const open: SpanningDelimiters = { math: false, bracketMath: false, comment: false };
  const tree = parser.parse(tail);
  for (let block = tree.topNode.firstChild; block; block = block.nextSibling) {
    const lineStart = tail.lastIndexOf('\n', block.from - 1) + 1;
    if (
      previousEnd >= 0
      && !open.math
      && !open.bracketMath
      && !open.comment
      && BLANK_LINE_PATTERN.test(tail.slice(previousEnd, lineStart + 1))
      && (!previousIsList || tail.indexOf('\n', block.from) !== -1)
    ) {
      boundary = lineStart;
    }
    if (!CODE_BLOCK_NODES.has(block.name)) {
      let text = tail.slice(block.from, block.to);
      if (/[`~]|\n(?: {4}|\t)/.test(text)) {
        // Code, inline or nested in a container such as a list, may hold literal delimiters; blank out its content.
        const blockFrom = block.from;
        const codeRanges: Array<{ from: number; to: number }> = [];
        tree.iterate({
          from: block.from,
          to: block.to,
          enter(node) {
            if (node.name !== 'InlineCode' && !CODE_BLOCK_NODES.has(node.name)) return undefined;
            codeRanges.push({ from: node.from - blockFrom, to: node.to - blockFrom });
            return false;
          },
        });
        for (const range of codeRanges.reverse()) {
          // Lines stay, so delimiters still read as starting or ending their own lines.
          text = text.slice(0, range.from) + text.slice(range.from, range.to).replace(/[^\n]/g, ' ') + text.slice(range.to);
        }
      }
      toggleSpanningDelimiters(text, open);
    }
    previousEnd = block.to;
    previousIsList = LIST_NODES.has(block.name);
  }
  return from + boundary;
}
