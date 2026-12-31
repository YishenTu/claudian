import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';

const project = {
  id: 'project-42',
  name: 'Alpha & Beta',
  instructions: 'Ship the importer.\n\nKeep the old format readable.',
  memoryPath: '.claudian/projects/alpha-beta/MEMORY.md',
};

describe('project member instructions', () => {
  it('gives ordinary chats the project identity, memory and user instructions', () => {
    const prompt = renderProjectMemberInstructions(project);
    expect(prompt).toContain('**Alpha & Beta** (`project-42`)');
    expect(prompt).toContain(`Read the shared project memory at \`${project.memoryPath}\` first`);
    expect(prompt).toContain('Follow the user’s latest instructions');
    expect(prompt).toContain('Distinguish assumptions from requirements');
    expect(prompt).toContain('marking superseded decisions');
    expect(prompt).toContain('**State**');
    expect(prompt).toContain('**Dead ends**');
    expect(prompt).toContain('Re-read the file before editing and make targeted changes');
    expect(prompt).toContain('Mention or link it in replies only when asked');
    expect(prompt).toContain('self-contained request');
    expect(prompt).toContain('limit the search to this project');
    expect(prompt.endsWith(`## Project Instructions\n\n${project.instructions}`)).toBe(true);
  });

  it('injects only project-authored guidance for experimental roles', () => {
    expect(renderProjectMemberInstructions(project, 'experimental-chat')).toBe(`## Project Instructions\n\n${project.instructions}`);
  });

  it.each(['experimental-chat', 'chat'] as const)('omits empty instructions in %s', mode => {
    expect(renderProjectMemberInstructions({ ...project, instructions: '   ' }, mode)).not.toContain('## Project Instructions');
    expect(renderProjectMemberInstructions({ ...project, instructions: '\n Do X.  ' }, mode)).toMatch(/## Project Instructions\n\nDo X\.$/);
  });
});
