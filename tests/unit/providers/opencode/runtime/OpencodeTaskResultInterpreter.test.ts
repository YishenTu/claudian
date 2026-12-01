import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { normalizeOpencodeToolInput } from '@/providers/opencode/normalization/opencodeToolNormalization';
import { opencodeProviderRegistration } from '@/providers/opencode/registration';

registerProviderModules([claudeProviderRegistration, opencodeProviderRegistration]);

it('preserves OpenCode task descriptions and plain output through its registered interpreter', () => {
  const interpreter = ProviderRegistry.getTaskResultInterpreter('opencode');
  const input = normalizeOpencodeToolInput('task', { description: 'Explore notes', prompt: 'Find references', subagent_type: 'explore' });
  expect(interpreter.describeTask(input)).toEqual({ mode: null, description: 'Explore notes', prompt: 'Find references' });
  expect(interpreter.interpretLaunch('References found', false)).toEqual({ mode: 'sync', agentId: null, result: 'References found' });
  expect(interpreter.interpretResult('<result>Literal tool output</result>', false, { mode: 'sync' })).toEqual({ status: 'completed', result: '<result>Literal tool output</result>' });
  expect(interpreter.interpretResult('Task failed', true, { mode: 'sync' }).status).toBe('error');
});

it('unwraps the native v2 subagent envelope into the card result', () => {
  const interpreter = ProviderRegistry.getTaskResultInterpreter('opencode');
  const answer = '40 entries at root.\n\nFirst file: `AGENTS.md`.';
  expect(interpreter.interpretResult(`<subagent sessionID="ses_child" state="completed">\n${answer}\n</subagent>`, false, { mode: 'sync' }))
    .toEqual({ status: 'completed', result: answer });
  expect(interpreter.interpretResult([{ type: 'text', text: `<subagent sessionID="ses_child" state="failed">\nModel unavailable\n</subagent>` }], false, { mode: 'sync' }))
    .toEqual({ status: 'error', result: 'Model unavailable' });
  expect(interpreter.interpretResult(`<subagent sessionID="ses_child" state="cancelled">\nSubagent cancelled\n</subagent>`, false, { mode: 'sync' }))
    .toEqual({ status: 'cancelled', result: 'Subagent cancelled' });
});

it('binds a native v2 background launch to the child session used by completion events', () => {
  const interpreter = ProviderRegistry.getTaskResultInterpreter('opencode');
  const result = 'The subagent is working in the background (sessionID: ses_child). You will be notified automatically when it finishes.';
  expect(interpreter.interpretLaunch(result, false)).toEqual({ mode: 'async', agentId: 'ses_child', result });
  // The native result metadata decides before the launch wording, which OpenCode may reword.
  const reworded = 'Subagent started in the background.';
  expect(interpreter.interpretLaunch(reworded, false, { rawOutput: { metadata: { sessionID: 'ses_child', status: 'running' } } }))
    .toEqual({ mode: 'async', agentId: 'ses_child', result: reworded });
  expect(interpreter.interpretLaunch('Child answer', false, { rawOutput: { metadata: { sessionID: 'ses_child', status: 'completed' } } }))
    .toEqual({ mode: 'sync', agentId: 'ses_child', result: 'Child answer' });
});

it('names the child of a foreground run stored without metadata, whatever state its envelope reports', () => {
  const interpreter = ProviderRegistry.getTaskResultInterpreter('opencode');
  for (const state of ['completed', 'cancelled', 'failed']) {
    const result = `<subagent sessionID="ses_child" state="${state}">\nStopped\n</subagent>`;
    expect(interpreter.interpretLaunch(result, false)).toMatchObject({ mode: 'sync', agentId: 'ses_child' });
  }
});
