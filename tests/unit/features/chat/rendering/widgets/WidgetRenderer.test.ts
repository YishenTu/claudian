import { readWidgetFenceBlock } from '@/features/chat/rendering/widgets/WidgetRenderer';

describe('readWidgetFenceBlock', () => {
  it.each([
    ['a backtick opener whose info string holds a backtick', '```claudian-widget title="A `code` example"\nbody\n```\n', null],
    ['a tilde opener whose info string holds a backtick', '~~~claudian-widget title="A `code` example"\nbody\n~~~\n', 'body'],
    ['a longer closer', '```claudian-widget\nbody\n`````\n', 'body'],
    ['a shorter fence inside the body', '````claudian-widget\n```\ninner\n```\n````\n', '```\ninner\n```'],
  ])('reads %s', (_name, source, body) => {
    expect(readWidgetFenceBlock(source)?.body ?? null).toBe(body);
  });

  it('treats a closer as final only once its line ends, unless the text is complete', () => {
    const source = '~~~claudian-widget\n<pre>\n~~~';
    expect(readWidgetFenceBlock(source, { complete: false })).toMatchObject({ closed: false, body: '<pre>\n~~~' });
    expect(readWidgetFenceBlock(source, { complete: true })).toMatchObject({ closed: true, body: '<pre>' });
    expect(readWidgetFenceBlock(`${source}\n`, { complete: false })).toMatchObject({ closed: true, body: '<pre>' });
  });
});
