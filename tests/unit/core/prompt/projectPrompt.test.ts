import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';

const project = {
  id: 'project-42',
  name: 'Alpha & Beta',
  instructions: 'Ship the importer.\n\nKeep the old format readable.',
  memoryPath: '.claudian/projects/alpha-beta/MEMORY.md',
};

describe('project member instructions', () => {
  it('identifies the project and its shared memory responsibilities', () => {
    const prompt = renderProjectMemberInstructions(project);
    expect(prompt).toContain('member of the Claudian project **Alpha & Beta**');
    expect(prompt).toContain(project.instructions);
    expect(prompt).toContain(`\`${project.memoryPath}\``);
    expect(prompt).toContain('Read it first');
    expect(prompt).toContain("Treat the user's latest instructions as authoritative");
    expect(prompt).toContain('Distinguish explicit requirements from assumptions');
    expect(prompt).toContain('Record decisions with their reasons');
    expect(prompt).toContain('State section');
    expect(prompt).toContain('Dead ends section');
    expect(prompt).toContain('Re-read it right before editing');
    expect(prompt).toContain('make targeted edits');
    expect(prompt).toContain('Do not mention, cite, or link it');
  });

  it('lists fellow sessions directly by the member project id', () => {
    const prompt = renderProjectMemberInstructions(project);
    expect(prompt).toMatch(/claudian_list_destinations.*projectId: "project-42"/);
    expect(prompt).not.toContain('includeProjects');
    expect(prompt).toContain('claudian_read_session');
  });

  it('guides handoffs to new and existing sessions with self-contained messages', () => {
    const prompt = renderProjectMemberInstructions(project);
    expect(prompt).toMatch(/hand off, delegate, or coordinate work.*claudian_create_session.*existing.*claudian_send_message/);
    expect(prompt).toContain('both tools');
    expect(prompt).toContain('self-contained');
    expect(prompt).toContain('recipient cannot see this conversation');
    expect(prompt).toMatch(/claudian_create_session.*join this project unless.*projectId/);
  });

  it('guides independent project starts by intent rather than changing worker roles by project', () => {
    const prompt = renderProjectMemberInstructions(project, 'experimental-chat');
    expect(prompt).toMatch(/new_chat.*quick_chat.*projectId/);
    expect(prompt).not.toContain('Passing a different project ID starts');
  });

  it('substitutes "None." for empty instructions and trims surrounding whitespace', () => {
    const render = (instructions: string) => renderProjectMemberInstructions({ ...project, instructions });
    expect(render('')).toContain('### Project Instructions\n\nNone.\n\n### Project Memory');
    expect(render('\n  Do X.  \n')).toContain('### Project Instructions\n\nDo X.\n\n### Project Memory');
  });
});
