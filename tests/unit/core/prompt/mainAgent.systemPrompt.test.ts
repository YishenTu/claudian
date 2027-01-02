import { buildSystemPrompt } from '@/core/prompt/mainAgent';

const unix = { platformFamily: 'unix' } as const;

describe('shared prompt', () => {
  it('distinguishes linked content from the open note and individual mentions in Quick Chat', () => {
    const prompt = buildSystemPrompt(unix);
    expect(prompt).toMatch(/^## Quick Chat/);
    expect(prompt).toContain('`<linked_content>`');
    expect(prompt).toContain('primary file or folder');
    expect(prompt).toContain('Inspect only what the request needs');
    expect(prompt).toContain('working directory and access permissions unchanged');
    expect(prompt).toContain('If the target is missing, say so');
    expect(prompt).toContain('leaves the link unchanged');
    expect(prompt).not.toMatch(/Task\.md|Mail|## Coordination|## Artifacts|## Project/);
  });

  it('puts optional guidance last and preserves its internal formatting', () => {
    const prompt = buildSystemPrompt({
      ...unix, customPrompt: '  Be brief. ', profilePrompt: ' Review. ', sessionInstructions: '## Project\n\nFirst.\n\nSecond.',
    });
    expect(prompt.endsWith('## Custom Instructions\n\nBe brief.\n\n## Profile\n\nReview.\n\n## Project\n\nFirst.\n\nSecond.')).toBe(true);
  });

  it.each([undefined, '', '   \n'])('omits empty user and project sections (%s)', value => {
    const prompt = buildSystemPrompt({ ...unix, customPrompt: value, profilePrompt: value, sessionInstructions: value, userName: value });
    expect(prompt).not.toMatch(/## Custom Instructions|## Profile|## Project|user’s name/);
    expect(prompt).toBe(buildSystemPrompt(unix));
  });

  it.each([undefined, 'orchestrator', 'worker'] as const)('routes user schedules and agent waits separately for %s', chatRole => {
    const prompt = buildSystemPrompt({ ...unix, chatRole });
    expect(prompt.match(/Use Claudian’s scheduler by default/g)).toHaveLength(1);
    expect(prompt).toContain('Use the harness’s scheduler, if any, only when the user explicitly requests it.');
    expect(prompt).not.toMatch(/cloud scheduling|native cron|while Obsidian is closed/i);
    expect(prompt).toContain('Use a delayed agent message for a wait you initiate yourself.');
  });

  it.each([undefined, 'orchestrator', 'worker'] as const)('keeps the same vault and widget rules for %s', chatRole => {
    const prompt = buildSystemPrompt({ ...unix, chatRole, userName: '  Bob  ', vaultPath: '/vault/', customPrompt: 'Be brief.' });
    expect(prompt).toContain('**Bob**');
    expect(prompt.match(/prefer Claudian sessions for delegation/g)).toHaveLength(1);
    expect(prompt).toContain('check `claudian_list_profiles`');
    expect(prompt).toContain('delegation fallback');
    expect(prompt).toContain('Reserve native subagents, if any, for quick lookups and operations that require them.');
    expect(prompt).not.toMatch(/<claudian_overrides>|Antigravity/);
    expect(prompt).toContain('Decode XML escapes in context attributes exactly once');
    expect(prompt).toContain('editor, browser or Canvas selections');
    expect(prompt).toContain('Obsidian CLI’s `file` command');
    expect(prompt).toContain('clickable wikilinks for vault files and embeds for images');
    expect(prompt).toContain('absolute paths for filesystem and shell operations');
    expect(prompt).toContain('exact vault-relative paths in Obsidian CLI and API calls');
    expect(prompt).toContain('Never use shell `mv`');
    expect(prompt).toContain('Await `app.fileManager.renameFile`');
    expect(prompt).toContain('Permanent deletion requires an explicit request');
    expect(prompt).toContain('Before the first `claudian-widget`, read `/vault/.claudian/widget-guide/README.md`');
    expect(prompt).toContain('complete fence unindented between blank lines');
    expect(prompt).toContain('`title` and any `libs` on the opening line');
    expect(prompt).toContain('outside lists, blockquotes and callouts');
    expect(prompt.indexOf('### Widgets')).toBeLessThan(prompt.indexOf('## Custom Instructions'));
    expect(prompt).not.toMatch(/Vault Name|<editor_selection path=|example\.com|## Tool Usage Guidelines|### WebSearch|### TodoWrite/);
  });

  it.each([
    ['vault', '', 'the Vault root'],
    ['vault', '- Attachments', '"- Attachments" relative to the Vault root'],
    ['note', '', "the source note's folder"],
    ['note', 'Images', `"Images" relative to the source note's folder`],
  ] as const)('describes %s attachments in "%s"', (relativeTo, path, expected) => {
    const prompt = buildSystemPrompt({ ...unix, attachmentFolder: { relativeTo, path } });
    expect(prompt).toContain(`For unresolved embeds, check ${expected}.`);
  });

  it('keeps lookup guidance without guessing a preference', () => {
    const prompt = buildSystemPrompt(unix);
    expect(prompt).not.toContain('For unresolved embeds, check');
    expect(prompt).toContain('Disambiguate duplicate names with vault-relative paths');
  });
});

it.each(['orchestrator', 'worker'] as const)('puts the %s role first and leaves live facts in the tool', chatRole => {
  const prompt = buildSystemPrompt({ ...unix, chatRole, customPrompt: 'Custom.', profilePrompt: 'Profile.',
    sessionInstructions: '## Project Instructions\n\nProject.' });
  expect(prompt.match(/^## .+$/gm)).toEqual([
    '## Role & Working Model', '## Continuity', '## Coordination', '## Artifacts',
    '## Communication & Scheduling', '## Technical Reference', '## Custom Instructions', '## Profile',
    '## Project Instructions',
  ]);
  expect(prompt).toContain('Brief exchanges need no setup');
  expect(prompt).toMatch(/For ongoing work, .*check `claudian_context` first\. Then read the relevant artifacts/);
  expect(prompt.match(/claudian_\w+/g)).toEqual(['claudian_context', 'claudian_list_profiles']);
  expect(prompt).not.toMatch(/linked_content|set_folder|new_chat|session_id|threadId/);
  expect(prompt).toContain('your direction’s **State**');
  expect(prompt).toContain('Re-read shared files when resuming');
});

it.each(['orchestrator', 'worker'] as const)('keeps disposable work out of the %s task folder', chatRole => {
  const prompt = buildSystemPrompt({ ...unix, chatRole });
  expect(prompt).toContain('including files in subfolders');
  expect(prompt).toContain('Keep scratch files and intermediate outputs outside the vault');
  expect(prompt).toContain('Update the current artifact in place');
  expect(prompt).toContain('preserve others’ contributions');
});

it('leaves worker reporting discretionary unless requested and avoids owner-only instructions', () => {
  const prompt = buildSystemPrompt({ ...unix, chatRole: 'worker' });
  expect(prompt).toContain('Otherwise, decide whether a reply would help');
  expect(prompt).toContain('tell the orchestrator what you sent');
  expect(prompt).not.toMatch(/Register it|title or folder change|preferred location/);
});

it('requires registration even for solo work and lets orchestrators ask for replies', () => {
  const prompt = buildSystemPrompt({ ...unix, chatRole: 'orchestrator' });
  expect(prompt).toContain('configured task folder location');
  expect(prompt).toContain('unless the user asks for a different location');
  expect(prompt).toContain('create and register the task folder and its `Task.md`');
  expect(prompt).not.toContain('organize similar work');
  expect(prompt).not.toContain('vault root only as a fallback');
  expect(prompt).toContain('before saving task artifacts');
  expect(prompt).toContain('If you need a reply, ask for it explicitly');
});
