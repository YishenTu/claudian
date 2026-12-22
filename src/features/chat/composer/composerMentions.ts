import { isValidSessionMetadataId } from '@/core/bootstrap/storagePaths';
import { createMarkdownTextTokenFilter, type MarkdownTextTokenFilter } from '@/utils/markdownTextTokens';

export interface ComposerMention {
  index: number;
  fullMatch: string;
  title: string;
  target: 'session' | 'profile';
  id: string;
}

export function formatComposerMention(title: string, id: string, target: ComposerMention['target']): string {
  const escaped = title.replace(/\r\n|[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
  return `@[${escaped}](claudian-${target}:${id}) `;
}

export function findComposerMentions(
  text: string, filter: MarkdownTextTokenFilter = createMarkdownTextTokenFilter(text),
): ComposerMention[] {
  if (!text.includes('@[')) return [];
  const pattern = /@\[((?:\\[\\\]]|[^\]\\\r\n])*)\]\(claudian-(session|profile):([^)\r\n]+)\)/g;
  return filter([...text.matchAll(pattern)]
    .filter(match => match[2] === 'profile' || isValidSessionMetadataId(match[3]))
    .map(match => ({
      index: match.index,
      fullMatch: match[0],
      title: match[1].replace(/\\([\\\]])/g, '$1'),
      target: match[2] === 'profile' ? 'profile' as const : 'session' as const,
      id: match[3],
    })), true);
}
