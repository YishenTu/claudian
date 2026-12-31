import { drawTaskStamp } from '@/features/chat/scheduled/postageStamp';

/** Mail that is done with fades. Mail that has been delivered carries a postmark. */
type StampState = 'fresh' | 'postmarked' | 'read' | 'paused';

/** One row in any folder: the title, then who and when, with the letter's stamp in its corner. */
export function fillMailRow(row: HTMLElement, { title, name, at, stamp }: {
  title: string;
  name?: string;
  at: Date;
  stamp: StampState;
}): HTMLElement {
  row.addClass('claudian-mail-row');
  row.createSpan({ cls: 'claudian-mail-row-title', text: title });
  const detail = row.createSpan({ cls: 'claudian-mail-row-detail' });
  if (name) detail.createSpan({ cls: 'claudian-mail-row-name', text: name });
  const when = detail.createSpan({ cls: 'claudian-mail-row-when' });
  drawTaskStamp(row.createSpan({ cls: `claudian-mail-row-stamp claudian-mail-row-stamp--${stamp}` }).createSpan(), at);
  return when;
}
