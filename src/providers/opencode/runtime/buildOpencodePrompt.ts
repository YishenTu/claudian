import { appendExecutionContext } from '@/core/prompt/promptContext';

import type { ProviderExecutionContext } from '../../../core/execution';
import type { ImageAttachment } from '../../../core/types';

export interface OpencodePromptRequest {
  text: string;
  images?: ImageAttachment[];
  context?: ProviderExecutionContext;
}

/** A native attachment, sent by URI. */
export interface OpencodePromptFile {
  readonly uri: string;
}

/** Native prompt input: composed text plus attached files. */
export interface OpencodePrompt {
  readonly text: string;
  readonly files: readonly OpencodePromptFile[];
  /** Length of the typed input that starts `text`; captured context follows it. */
  readonly userTextLength: number;
}

export function buildOpencodePrompt(request: OpencodePromptRequest): OpencodePrompt {
  const files = (request.images ?? []).flatMap(image => (
    image.data ? [{ uri: `data:${image.mediaType};base64,${image.data}` }] : []
  ));
  return {
    text: appendExecutionContext(request.text, request.context),
    files,
    userTextLength: request.text.length,
  };
}
