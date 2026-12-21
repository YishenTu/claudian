import { capturedSelectionPrompt, capturedSelections } from '@test/helpers/capturedSelections';

import {
  appendContextFiles,
  appendExecutionContext,
  extractUserDisplayContent,
  extractUserQuery,
  formatLinkedContent,
  getUserDisplayText,
} from '@/core/prompt/promptContext';

describe('formatLinkedContent', () => {
  it('formats a content path as a canonical XML attribute', () => {
    expect(formatLinkedContent('notes/test.md')).toBe(
      '<linked_content path="notes/test.md" />'
    );
  });

  it('escapes paths with XML special characters', () => {
    expect(formatLinkedContent('notes/my "file" & <draft>.md')).toBe(
      '<linked_content path="notes/my &quot;file&quot; &amp; &lt;draft&gt;.md" />'
    );
  });
});

describe('Linked content reference', () => {
  it('appends Linked content with a double newline separator', () => {
    const result = appendExecutionContext('Hello', { linkedContent: { path: 'notes/test.md' } });
    expect(result).toBe(
      'Hello\n\n<linked_content path="notes/test.md" />'
    );
  });

  it('preserves original prompt content', () => {
    const result = appendExecutionContext('Multi\nline\nprompt', { linkedContent: { path: 'test.md' } });
    expect(result.startsWith('Multi\nline\nprompt\n\n')).toBe(true);
  });
});

describe('extractUserDisplayContent', () => {
  it('does not interpret query wrappers as structured context', () => {
    expect(extractUserDisplayContent('<query>Question</query>')).toBeUndefined();
  });

  describe('current format with user content first', () => {
    it.each([
      'User query\n\n<linked_note>\ntest.md\n</linked_note>',
      'User query\n\n<linked_note path="test.md" />',
      'User query\n\n<current_note>\ntest.md\n</current_note>',
      'User query\n[Current note: test.md]',
      'User query\n[Editor selection from test.md:\nselected\n]',
    ])('does not interpret retired context markers as structured context: %s', (prompt) => {
      expect(extractUserDisplayContent(prompt)).toBeUndefined();
      expect(extractUserQuery(prompt)).toBe(prompt);
    });

    it('extracts content before editor_selection tag', () => {
      const prompt = 'Edit this\n\n<editor_selection path="test.md">\nselected\n</editor_selection>';
      expect(extractUserDisplayContent(prompt)).toBe('Edit this');
    });

    it('extracts content before editor_cursor tag', () => {
      const prompt = 'Insert here\n\n<editor_cursor path="test.md">\n</editor_cursor>';
      expect(extractUserDisplayContent(prompt)).toBe('Insert here');
    });

    it('extracts content before context_files tag', () => {
      const prompt = 'Use these files\n\n<context_files>\nfile1.md\n</context_files>';
      expect(extractUserDisplayContent(prompt)).toBe('Use these files');
    });

    it('handles multiple context tags - extracts before first one', () => {
      const prompt = 'Query\n\n<linked_content path="test.md" />\n\n<editor_selection path="x">\ny\n</editor_selection>';
      expect(extractUserDisplayContent(prompt)).toBe('Query');
    });

    it('extracts content before browser_selection tag', () => {
      const prompt = 'Summarize this\n\n<browser_selection source="surfing-view">\nselected web content\n</browser_selection>';
      expect(extractUserDisplayContent(prompt)).toBe('Summarize this');
    });

    it('trims whitespace from extracted content', () => {
      const prompt = '  spaced query  \n\n<linked_content path="test.md" />';
      expect(extractUserDisplayContent(prompt)).toBe('spaced query');
    });
  });

  describe('edge cases', () => {
    it('returns undefined for empty string', () => {
      expect(extractUserDisplayContent('')).toBeUndefined();
    });

    it('returns undefined for plain text without XML context', () => {
      expect(extractUserDisplayContent('Just a plain prompt')).toBeUndefined();
    });

    it('returns undefined for null-ish input', () => {
      expect(extractUserDisplayContent(null as unknown as string)).toBeUndefined();
      expect(extractUserDisplayContent(undefined as unknown as string)).toBeUndefined();
    });
  });

  it('extracts content before canonical linked_content', () => {
    const text = 'Query\n\n<linked_content path="Projects/Research" />';
    expect(extractUserDisplayContent(text)).toBe('Query');
  });

  it('extracts content before canvas_selection', () => {
    const text = 'Query\n\n<canvas_selection path="my.canvas">\nnode1, node2\n</canvas_selection>';
    expect(extractUserDisplayContent(text)).toBe('Query');
  });

  it('does not extract context without a double newline separator', () => {
    const text = 'Query\n<linked_content path="test.md" />';
    expect(extractUserDisplayContent(text)).toBeUndefined();
  });

  it('does not extract unrelated XML tags', () => {
    const text = 'Query\n\n<other_tag>\ncontent\n</other_tag>';
    expect(extractUserDisplayContent(text)).toBeUndefined();
  });

  it('does not hide ordinary XML-like user text', () => {
    expect(extractUserDisplayContent('What does <xml> mean?')).toBeUndefined();
  });
});

describe('extractUserQuery', () => {
  describe('with structured XML context', () => {
    it('preserves query tags as ordinary user text', () => {
      expect(extractUserQuery('<query>Question</query>')).toBe('<query>Question</query>');
    });

    it('extracts content before XML context tags', () => {
      const prompt = 'User query\n\n<linked_content path="test.md" />';
      expect(extractUserQuery(prompt)).toBe('User query');
    });
  });

  describe('fallback tag stripping', () => {
    it.each([
      'Query <linked_content path="test.md" /> continues',
      'Query <linked_content>test.md</linked_content> continues',
    ])('strips linked_content tags without structured format: %s', (prompt) => {
      expect(extractUserQuery(prompt)).toBe('Query continues');
    });

    it('strips editor_selection tags', () => {
      const prompt = 'Query <editor_selection path="x">text</editor_selection> end';
      expect(extractUserQuery(prompt)).toBe('Query end');
    });

    it('strips editor_cursor tags', () => {
      const prompt = 'Query <editor_cursor path="x"></editor_cursor> end';
      expect(extractUserQuery(prompt)).toBe('Query end');
    });

    it('strips context_files tags', () => {
      const prompt = 'Query <context_files>file.md</context_files> end';
      expect(extractUserQuery(prompt)).toBe('Query end');
    });

    it('strips canvas_selection tags', () => {
      const prompt = 'Query <canvas_selection path="x.canvas">node1</canvas_selection> end';
      expect(extractUserQuery(prompt)).toBe('Query end');
    });

    it('strips browser_selection tags', () => {
      const prompt = 'Query <browser_selection source="surfing-view">selection</browser_selection> end';
      expect(extractUserQuery(prompt)).toBe('Query end');
    });

    it('strips multiple tag types', () => {
      const prompt = '<linked_content>a.md</linked_content>Query<context_files>b.md</context_files>';
      expect(extractUserQuery(prompt)).toBe('Query');
    });
  });

  describe('edge cases', () => {
    it('returns empty string for empty input', () => {
      expect(extractUserQuery('')).toBe('');
    });

    it('returns empty string for null-ish input', () => {
      expect(extractUserQuery(null as unknown as string)).toBe('');
      expect(extractUserQuery(undefined as unknown as string)).toBe('');
    });

    it('returns trimmed plain text when no tags present', () => {
      expect(extractUserQuery('  plain query  ')).toBe('plain query');
    });
  });
});

describe('session message envelope in history display', () => {
  const hint = 'Replying is optional. If a response is needed, call claudian_send_message with this session_id.';
  const envelope = (body: string) => '<session_message from="Planner &quot;A&quot;" session_id="conv-1">\n'
    + `<![CDATA[${body}]]>\n</session_message>\n${hint}`;

  it('unwraps the sender envelope to the delivered body in both history display paths', () => {
    expect(extractUserDisplayContent(envelope('Please review notes/a.md'))).toBe('Please review notes/a.md');
    expect(extractUserQuery(envelope('  Please review  '))).toBe('Please review');
  });

  it('keeps envelope bodies intact when they contain context-like or closing markup', () => {
    const body = 'Summary\n\n<context_files>\nx\n</context_files>\n</session_message> after';
    expect(extractUserDisplayContent(envelope(body))).toBe(body);
    expect(extractUserDisplayContent(envelope('a ]]]]><![CDATA[> b'))).toBe('a ]]> b');
  });

  it('unwraps the envelope before context appended to the native prompt', () => {
    expect(extractUserDisplayContent(`${envelope('Body')}\n\n<linked_content path="a.md" />`)).toBe('Body');
    expect(extractUserQuery(`${envelope('Body')}\n\n<linked_content path="a.md" />`)).toBe('Body');
  });

  it('compares a live display body and its native envelope equally', () => {
    const body = 'Check <linked_content path="x.md" /> please';
    expect(extractUserQuery(envelope(body))).toBe(extractUserQuery(body));
  });

  it('does not unwrap user text that only resembles an envelope', () => {
    expect(extractUserDisplayContent('<session_message from="x" session_id="y">\nunterminated')).toBeUndefined();
    expect(extractUserDisplayContent(`Quoted: ${envelope('Body')}`)).toBeUndefined();
  });
});

describe('appendContextFiles', () => {
  it('appends context files in XML format', () => {
    const result = appendContextFiles('Query', ['file1.md', 'file2.md']);
    expect(result).toBe(
      'Query\n\n<context_files>\n<context_file path="file1.md" />\n<context_file path="file2.md" />\n</context_files>',
    );
  });

  it('escapes special characters in file paths', () => {
    const result = appendContextFiles('Query', ['my "file" & notes.md']);
    expect(result).toBe(
      'Query\n\n<context_files>\n<context_file path="my &quot;file&quot; &amp; notes.md" />\n</context_files>',
    );
  });

  it('handles empty file array', () => {
    const result = appendContextFiles('Query', []);
    expect(result).toBe('Query\n\n<context_files>\n\n</context_files>');
  });
});


describe('session reference context', () => {
  it('renders escaped metadata, hidden in both history display paths', () => {
    const prompt = appendExecutionContext('ref @"Review"', { sessionReferences: [{
      id: 'conv-1-abc', title: 'Review "A" & <B>', providerId: 'codex',
      updatedAt: 'updated',
    }] });
    expect(prompt).toBe('ref @"Review"\n\n<context_sessions>\n<context_session title="Review &quot;A&quot; &amp; &lt;B&gt;" id="conv-1-abc" provider="codex" updated="updated" />\n</context_sessions>');
    expect(extractUserDisplayContent(prompt)).toBe('ref @"Review"');
    expect(extractUserQuery(prompt)).toBe('ref @"Review"');
    expect(extractUserQuery('Query <context_sessions>private</context_sessions> end')).toBe('Query end');
  });

  it('leaves inputs without references unchanged', () => {
    expect(appendExecutionContext('plain', { sessionReferences: [] })).toBe('plain');
  });
});


describe('captured selections', () => {
  it('renders ordered captures once and hides them in display', () => {
    const prompt = appendExecutionContext('Question', capturedSelections);
    expect(prompt).toBe('Question\n\n' + capturedSelectionPrompt);
    expect(extractUserDisplayContent(prompt)).toBe('Question');
    expect(extractUserQuery(prompt)).toBe('Question');
  });
});

describe('execution context', () => {
  const reference = { id: 'conv-1-ref', title: 'Review', providerId: 'codex', updatedAt: 'updated' };
  const sessions = '<context_sessions>\n<context_session title="Review" id="conv-1-ref" provider="codex" updated="updated" />\n</context_sessions>';

  it('appends Linked content, selections, then session references for every provider', () => {
    const prompt = appendExecutionContext('Question', {
      ...capturedSelections, sessionReferences: [reference], linkedContent: { path: 'note.md' },
    });
    expect(prompt).toBe(`Question\n\n<linked_content path="note.md" />\n\n${capturedSelectionPrompt}\n\n${sessions}`);
    expect(extractUserQuery(prompt)).toBe('Question');
  });

  it('leaves context-free input unchanged', () => {
    expect(appendExecutionContext('Question')).toBe('Question');
    expect(appendExecutionContext('Question', {})).toBe('Question');
  });

  it('keeps earlier session-reference-first prompts readable in history', () => {
    const legacyOrder = `Question\n\n${sessions}\n\n<linked_content path="note.md" />`;
    expect(extractUserDisplayContent(legacyOrder)).toBe('Question');
    expect(extractUserQuery(legacyOrder)).toBe('Question');
  });
});


describe('Markdown code context examples', () => {
  it.each([
    'Explain this XML:\n\n    <editor_selection path="note.md">hello</editor_selection>\n\nKeep the example.',
    'Explain this XML:\n\n    <linked_content path="example.md" />\n\nKeep the example.',
    'Explain this XML:\n\n```xml\n\n<editor_selection path="note.md">hello</editor_selection>\n```\nKeep the example.',
    'Explain this XML:\n\n~~~xml\n\n<context_files>example.md</context_files>\n~~~\nKeep the example.',
    'Explain `<editor_cursor path="note.md">hello</editor_cursor>` and keep this instruction.',
    'Explain `<linked_content path="example.md" />` and keep this instruction.',
  ])('preserves a code example with and without actual context: %s', body => {
    expect(getUserDisplayText({ content: body })).toBe(body);
    expect(extractUserQuery(body)).toBe(body);
    const prompt = appendExecutionContext(body, { linkedContent: { path: 'Real.md' } });
    expect(getUserDisplayText({ content: prompt })).toBe(body);
    expect(extractUserQuery(prompt)).toBe(body);
  });

  it('still strips real outside-code context containing a closed code payload', () => {
    expect(extractUserQuery('Ask<editor_selection>\n```ts\nconst x = 1;\n```\n</editor_selection>')).toBe('Ask');
  });

  it('finds real fallback context after a protected literal opener', () => {
    expect(extractUserQuery('Explain `<editor_selection>` then <editor_selection>private</editor_selection> end'))
      .toBe('Explain `<editor_selection>` then end');
  });
});

it('sends escaped profile context and strips it from both forms of restored user text', () => {
  const prompt = appendExecutionContext('Use @"Editor"', { profileReferences: [{ name: 'Editor', description: '"A" & <B>' }] });
  expect(prompt).toBe('Use @"Editor"\n\n<context_profiles>\n<context_profile name="Editor" description="&quot;A&quot; &amp; &lt;B&gt;" />\n</context_profiles>');
  expect(extractUserDisplayContent(prompt)).toBe('Use @"Editor"');
  expect(extractUserQuery(prompt)).toBe('Use @"Editor"');
  expect(extractUserQuery('Query <context_profiles>private</context_profiles> end')).toBe('Query end');
});
