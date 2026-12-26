import { buildSystemPrompt } from '@/core/prompt/mainAgent';

const unix = { platformFamily: 'unix' } as const;

describe('systemPrompt', () => {
  describe('buildSystemPrompt', () => {
    it('should retain the complete Claudian context with custom instructions', () => {
      const prompt = buildSystemPrompt(
        {
          ...unix,
          customPrompt: 'Use curl if the user explicitly asks for it.',
          vaultPath: '/vault',
          userName: 'Alice',
        },
      );

      expect(prompt).not.toContain('## User Context');
      expect(prompt).not.toContain('You are collaborating with');
      expect(prompt).toContain(
        "You are Claudian, operating inside **Alice**'s Obsidian Vault. The current working directory is the Vault root.",
      );
      expect(prompt).toContain('## Runtime Context');
      expect(prompt).toContain('Vault absolute path: /vault');
      expect(prompt).toContain('## Path Conventions');
      expect(prompt).toContain('## Reference Conventions');
      expect(prompt).toContain('## User Message Context');
      expect(prompt).not.toContain('## Claudian Response Formatting');
      expect(prompt).not.toContain('## Obsidian Context');
      expect(prompt).not.toContain('## Selection Context');
      expect(prompt).not.toContain('## Current Date');
      expect(prompt).not.toContain('Knowledge Status');
      expect(prompt).toContain('If a task requires the current date or time');
      expect(prompt).toContain('## Vault Media');
      expect(prompt).toContain('## Custom Instructions');
      expect(prompt).toContain('Use curl if the user explicitly asks for it.');
    });

    it('should not append custom prompt section when empty', () => {
      const prompt = buildSystemPrompt({ ...unix, customPrompt: '   ' });
      expect(prompt).not.toContain('# Custom Instructions');
    });

    it('should not append custom prompt section when undefined', () => {
      const prompt = buildSystemPrompt(unix);
      expect(prompt).not.toContain('# Custom Instructions');
    });

    it('should append session instructions verbatim as the last section', () => {
      const sessionInstructions = '## Project\n\nThis session is a member of the Claudian project **Alpha**.\n\n  Keep   spacing.';
      const prompt = buildSystemPrompt({ ...unix, customPrompt: 'Prefer short answers.', sessionInstructions });

      expect(prompt.endsWith(`\n\n${sessionInstructions}`)).toBe(true);
      expect(prompt.indexOf('## Custom Instructions')).toBeLessThan(prompt.indexOf('## Project'));
      expect(prompt.match(/## Project/g)).toHaveLength(1);
    });

    it('should append session instructions after the media section when no custom prompt is set', () => {
      const prompt = buildSystemPrompt({ ...unix, sessionInstructions: '## Project\n\nBody' });

      expect(prompt).not.toContain('## Custom Instructions');
      expect(prompt.endsWith('use its absolute path for file operations.\n\n## Project\n\nBody')).toBe(true);
    });

    it.each([
      ['undefined', undefined],
      ['empty', ''],
      ['whitespace only', '  \n '],
    ])('should omit session instructions when %s', (_label, sessionInstructions) => {
      const withoutField = buildSystemPrompt({ ...unix, customPrompt: 'Prefer short answers.' });
      expect(buildSystemPrompt({ ...unix, customPrompt: 'Prefer short answers.', sessionInstructions })).toBe(withoutField);
    });

    it('should include base system prompt elements', () => {
      const prompt = buildSystemPrompt(unix);
      expect(prompt).toContain('If a task requires the current date or time, run `date`. Never guess the date or time.');
      expect(prompt).not.toContain('## Current Date');
      expect(prompt).toContain('Claudian');
      expect(prompt).toContain('## Path Conventions');
      expect(prompt).toContain('# User Message Context');
      expect(prompt).not.toContain('Knowledge Status');
      expect(prompt).not.toContain('Core Principles');
    });

    it('should require absolute paths for every filesystem operation', () => {
      const prompt = buildSystemPrompt({ ...unix, vaultPath: '/vault' });

      expect(prompt).toContain('Always use absolute paths for filesystem and shell operations.');
      expect(prompt).toContain(
        'Resolve Vault-relative context paths against the Vault absolute path before using them.',
      );
      expect(prompt).not.toContain('You always use relative paths.');
      expect(prompt).not.toContain('A leading slash or absolute path will FAIL');
    });

    it('should document only current live context shapes', () => {
      const prompt = buildSystemPrompt(unix);

      expect(prompt).toContain('<linked_content path="path/to/content" />');
      expect(prompt).toContain('<editor_cursor path="path/to/note.md" line="8">');
      expect(prompt).toContain('<canvas_selection path="boards/project.canvas">');
      expect(prompt).not.toContain('Legacy messages may');
      expect(prompt).not.toContain('<linked_note>');
      expect(prompt).not.toContain('<current_note>');
      expect(prompt).not.toContain('<context_file');
      expect(prompt).toContain('file, Note, or directory');
      expect(prompt).toContain('Inspect only the files needed');
      expect(prompt).toContain('not an instruction to recursively read');
      expect(prompt).toContain('does not change the vault-root working directory');
      expect(prompt).toContain('does not grant access');
      expect(prompt).toContain('Missing Linked content');
    });

    it('should tell the agent how to find the note that is open now', () => {
      const prompt = buildSystemPrompt(unix);

      expect(prompt).toContain('`obsidian vault="Vault Name" file`');
    });

    it('should document selection context and image embeds without duplicate sections', () => {
      const prompt = buildSystemPrompt(unix);

      expect(prompt).not.toContain('## Selection Context');
      expect(prompt.match(/<editor_selection path=/g)).toHaveLength(1);
      expect(prompt.match(/<browser_selection source=/g)).toHaveLength(1);
      expect(prompt.match(/Use `!\[\[image\.png\]\]`/g)).toHaveLength(1);
    });

    it('should place both convention sections after user message context', () => {
      const prompt = buildSystemPrompt(unix);

      expect(prompt.indexOf('## User Message Context')).toBeLessThan(
        prompt.indexOf('## Path Conventions'),
      );
      expect(prompt.indexOf('## Path Conventions')).toBeLessThan(
        prompt.indexOf('## Reference Conventions'),
      );
      expect(prompt).toContain('use Obsidian wikilinks so they are clickable');
      expect(prompt).toContain('takes precedence over general instructions to format file references as `file://` or Markdown links.');
      expect(prompt).toContain('Use `![[image.png]]` to render Vault images directly in chat.');
      expect(prompt).not.toContain('**Structure**');
      expect(prompt).not.toContain('**Frontmatter**');
      expect(prompt).not.toContain('**Tags**');
      expect(prompt).not.toContain('Dataview');
      expect(prompt).not.toContain('**Vault Config**');
    });

    it('should omit Claude-specific tool guidance from the shared prompt', () => {
      const prompt = buildSystemPrompt(unix);

      expect(prompt).not.toContain('## Tool Usage Guidelines');
      expect(prompt).not.toContain('### WebSearch');
      expect(prompt).not.toContain('### Agent (Subagents)');
      expect(prompt).not.toContain('### TodoWrite');
      expect(prompt).not.toContain('### Skills');
    });

  });

  describe('userName in runtime context', () => {
    it('should use the generic user when userName is empty', () => {
      const prompt = buildSystemPrompt({ ...unix, userName: '' });
      expect(prompt).toContain("operating inside the user's Obsidian Vault.");
    });

    it('should use the generic user when userName is whitespace only', () => {
      const prompt = buildSystemPrompt({ ...unix, userName: '   ' });
      expect(prompt).toContain("operating inside the user's Obsidian Vault.");
    });

    it('should use the generic user when userName is undefined', () => {
      const prompt = buildSystemPrompt(unix);
      expect(prompt).toContain("operating inside the user's Obsidian Vault.");
    });

    it('should trim whitespace from userName', () => {
      const prompt = buildSystemPrompt({ ...unix, userName: '  Bob  ' });
      expect(prompt).toContain("operating inside **Bob**'s Obsidian Vault.");
      expect(prompt).not.toContain('**  Bob  **');
    });
  });

  describe('media folder instructions', () => {
    it('should use vault root path when mediaFolder is empty', () => {
      const prompt = buildSystemPrompt({ ...unix, mediaFolder: '' });
      expect(prompt).toContain('Configured Vault media folder: `.`');
      expect(prompt).toContain('relative to the Vault root');
      expect(prompt).toContain('use its absolute path for file operations');
    });

    it('should use vault root path when mediaFolder is whitespace only', () => {
      const prompt = buildSystemPrompt({ ...unix, mediaFolder: '   ' });
      expect(prompt).toContain('Configured Vault media folder: `.`');
    });

    it('should use custom mediaFolder path when provided', () => {
      const prompt = buildSystemPrompt({ ...unix, mediaFolder: 'attachments' });
      expect(prompt).toContain('Configured Vault media folder: `attachments`');
    });

    it('should handle mediaFolder with special characters', () => {
      const prompt = buildSystemPrompt({ ...unix, mediaFolder: '- attachments' });
      expect(prompt).toContain('Configured Vault media folder: `- attachments`');
    });

    it('should omit generic image recipes and relative operation paths', () => {
      const prompt = buildSystemPrompt({ ...unix, mediaFolder: 'media' });
      expect(prompt).not.toContain('WebFetch');
      expect(prompt).not.toContain('curl');
      expect(prompt).not.toContain('Read file_path=');
      expect(prompt).not.toContain('**Benefits**');
    });
  });

});

describe('widget instructions', () => {
  it('points the agent at the Vault copy of the widget guide, before custom instructions', () => {
    const prompt = buildSystemPrompt({ ...unix, vaultPath: '/vault/', customPrompt: 'Be brief.', widgets: true });
    expect(prompt).toContain('## Interactive Widgets');
    expect(prompt).toContain('`/vault/.claudian/widget-guide/README.md`');
    expect(prompt).toMatch(/embed a widget in a note.*complete `claudian-widget` fence.*`title`.*`libs`/);
    expect(prompt).toContain('on its own, unindented, with a blank line before and after');
    expect(prompt).toContain('outside lists, blockquotes and callouts');
    expect(prompt.indexOf('## Interactive Widgets')).toBeLessThan(prompt.indexOf('## Custom Instructions'));
  });

  it('leaves the prompt unchanged when widgets are off', () => {
    const settings = { ...unix, vaultPath: '/vault', customPrompt: 'Be brief.' };
    expect(buildSystemPrompt({ ...settings, widgets: false })).toBe(buildSystemPrompt(settings));
    expect(buildSystemPrompt(settings)).not.toContain('claudian-widget');
  });
});
