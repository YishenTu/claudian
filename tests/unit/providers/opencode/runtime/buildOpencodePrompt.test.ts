import { buildOpencodePrompt } from '@/providers/opencode/runtime/buildOpencodePrompt';

describe('buildOpencodePrompt text', () => {
  it('appends Claudian XML context to the user query', () => {
    const result = buildOpencodePrompt({
      context: {
        linkedContent: { path: 'notes/"today" & draft.md' },
        selections: [
          { kind: 'editor', selection: {
            mode: 'selection',
            notePath: 'notes/"today" & draft.md',
            selectedText: 'Selected text',
            startLine: 4,
            lineCount: 2,
          } },
          { kind: 'browser', selection: {
            selectedText: 'Browser quote',
            source: 'browser:https://example.com',
            title: 'Example',
            url: 'https://example.com',
          } },
        ],
      },
      text: 'Summarize this',
    });

    const prompt = result.text;
    expect(result.userTextLength).toBe('Summarize this'.length);
    expect(prompt.startsWith('Summarize this')).toBe(true);
    expect(prompt).toContain('<linked_content path="notes/&quot;today&quot; &amp; draft.md" />');
    expect(prompt).not.toMatch(/<(?:linked_note|current_note)\b/);
    expect(prompt).toContain('<editor_selection path="notes/&quot;today&quot; &amp; draft.md" lines="4-5">');
    expect(prompt).toContain('<browser_selection source="browser:https://example.com" title="Example" url="https://example.com">');
  });
});

describe('buildOpencodePrompt images', () => {
  it('attaches images as native data URIs beside the text', () => {
    const { text, files } = buildOpencodePrompt({
      images: [{
        data: 'base64-image',
        id: 'img-1',
        mediaType: 'image/png',
        name: 'diagram.png',
        size: 123,
        source: 'file',
      }],
      text: 'Inspect this image',
    });

    expect({ text, files }).toEqual({
      text: 'Inspect this image',
      files: [{ uri: 'data:image/png;base64,base64-image' }],
    });
  });
});
