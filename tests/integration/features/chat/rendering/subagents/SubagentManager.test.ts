/** @vitest-environment jsdom */
import '@/providers';

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ChatMessage, SubagentInfo, ToolCallInfo } from '@/core/types';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { ChatState } from '@/features/chat/state/ChatState';
import { setLocale } from '@/i18n/i18n';
import { codexSubagentLifecycleAdapter } from '@/providers/codex/normalization/codexSubagentNormalization';
import { deepseekSubagentAdapter } from '@/providers/deepseek/normalization/DeepSeekSubagents';

const createManager = () => {
  const updates: SubagentInfo[] = [];
  const manager = new SubagentManager((subagent) => {
    updates.push({ ...subagent });
  });
  return { manager, updates };
};

const createParent = () => document.body.createDiv();

describe('SubagentManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ============================================
  // Async Lifecycle Tests (migrated from AsyncSubagentManager)
  // ============================================

  describe('async lifecycle', () => {
    it('reports whether any async subagent remains active', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      expect(manager.hasActiveAsyncSubagents()).toBe(false);

      manager.handleTaskToolUse(
        'task-1',
        { description: 'Background', run_in_background: true },
        parentEl,
      );
      expect(manager.hasActiveAsyncSubagents()).toBe(true);

      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'provider-task-1',
        toolUseId: 'task-1',
        status: 'completed',
        result: 'Done',
      });

      expect(manager.hasActiveAsyncSubagents()).toBe(false);
    });

    it('keeps one canonical task record across notification and late launch events', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse(
        'task-1',
        { description: 'Background', run_in_background: true },
        parentEl,
      );
      const pending = manager.getByTaskId('task-1');

      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'provider-task-1',
        toolUseId: 'task-1',
        status: 'completed',
        result: 'Done',
      });
      manager.handleTaskToolResult('task-1', JSON.stringify({ agent_id: 'agent-1' }));

      const completed = manager.getByTaskId('task-1');
      expect(completed).toBe(pending);
      expect(completed).toMatchObject({
        agentId: 'agent-1',
        asyncStatus: 'completed',
        result: 'Done',
      });
    });

    it('does not downgrade a hydrated result when a notification is replayed', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();
      const completion = {
        type: 'async_subagent_completion' as const,
        providerSessionId: 'session-1',
        taskId: 'provider-task-1',
        toolUseId: 'task-1',
        status: 'completed' as const,
        result: 'Notification summary',
      };

      manager.handleTaskToolUse('task-1', { run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-1', JSON.stringify({ agent_id: 'agent-1' }));
      manager.handleAsyncSubagentCompletion(completion);
      const completed = manager.getByTaskId('task-1')!;
      completed.result = 'Hydrated full result';
      const updateCount = updates.length;

      manager.handleAsyncSubagentCompletion(completion);

      expect(completed.result).toBe('Hydrated full result');
      expect(updates).toHaveLength(updateCount);
    });

    it('keeps the first native terminal notification when a conflicting replay arrives', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { run_in_background: true }, parentEl);
      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'provider-task-1',
        toolUseId: 'task-1',
        status: 'completed',
        result: 'Completed first',
      });
      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'provider-task-1',
        toolUseId: 'task-1',
        status: 'error',
        result: 'Conflicting replay',
      });

      expect(manager.getByTaskId('task-1')).toMatchObject({
        asyncStatus: 'completed',
        result: 'Completed first',
      });
    });

    it('treats toolUseId as authoritative when identifier namespaces collide', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse(
        'shared-id',
        { description: 'First', run_in_background: true },
        parentEl,
      );
      manager.handleTaskToolResult('shared-id', JSON.stringify({ agent_id: 'agent-1' }));
      manager.handleTaskToolUse(
        'task-2',
        { description: 'Second', run_in_background: true },
        parentEl,
      );
      manager.handleTaskToolResult('task-2', JSON.stringify({ agent_id: 'shared-id' }));

      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'shared-id',
        toolUseId: 'shared-id',
        status: 'completed',
        result: 'First done',
      });

      expect(manager.getByTaskId('shared-id')?.asyncStatus).toBe('completed');
      expect(manager.getByTaskId('task-2')?.asyncStatus).toBe('running');
    });

    it('keeps provider task IDs separate from tool-use IDs', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse(
        'shared-id',
        { description: 'Existing', run_in_background: true },
        parentEl,
      );
      manager.handleTaskToolResult('shared-id', JSON.stringify({ agent_id: 'agent-1' }));

      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'shared-id',
        status: 'completed',
        result: 'New task done',
      });

      expect(manager.getByTaskId('shared-id')?.asyncStatus).toBe('running');

      manager.handleTaskToolUse(
        'task-2',
        { description: 'New', run_in_background: true },
        parentEl,
      );
      manager.handleTaskToolResult('task-2', JSON.stringify({ agent_id: 'shared-id' }));

      expect(manager.getByTaskId('shared-id')?.asyncStatus).toBe('running');
      expect(manager.getByTaskId('task-2')).toMatchObject({
        asyncStatus: 'completed',
        result: 'New task done',
      });
    });

    it('reconciles a completion that arrives before its task tool use', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'provider-task-1',
        toolUseId: 'task-1',
        status: 'completed',
        result: 'Finished early',
      });
      manager.handleTaskToolUse(
        'task-1',
        { description: 'Background', run_in_background: true },
        parentEl,
      );

      expect(manager.getByTaskId('task-1')).toMatchObject({
        asyncStatus: 'completed',
        result: 'Finished early',
      });
    });

    it('transitions from pending to running when agent_id is parsed', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { description: 'Background', run_in_background: true }, parentEl);
      expect(manager.getByTaskId('task-1')?.asyncStatus).toBe('pending');

      manager.handleTaskToolResult('task-1', JSON.stringify({ agent_id: 'agent-123' }));

      const running = manager.getByTaskId('task-1');
      expect(running?.asyncStatus).toBe('running');
      expect(running?.agentId).toBe('agent-123');
      expect(updates[updates.length - 1].agentId).toBe('agent-123');
      expect(manager.isPendingAsyncTask('task-1')).toBe(false);
    });

    it('transitions from pending to running when agent_id exists only in toolUseResult', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-structured', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult(
        'task-structured',
        'Task launched',
        false,
        { rawOutput: { data: { agent_id: 'agent-structured-1' } } }
      );

      const running = manager.getByTaskId('task-structured');
      expect(running?.asyncStatus).toBe('running');
      expect(running?.agentId).toBe('agent-structured-1');
      expect(updates[updates.length - 1].agentId).toBe('agent-structured-1');
      expect(manager.isPendingAsyncTask('task-structured')).toBe(false);
    });

    it('transitions from pending to running when structured content carries agent_id', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-array', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult(
        'task-array',
        [{ type: 'text', text: '{"agent_id":"agent-array-1"}' }],
      );

      const running = manager.getByTaskId('task-array');
      expect(running?.asyncStatus).toBe('running');
      expect(running?.agentId).toBe('agent-array-1');
      expect(updates[updates.length - 1].agentId).toBe('agent-array-1');
      expect(manager.isPendingAsyncTask('task-array')).toBe(false);
    });

    it('moves to error when Task tool_result parsing fails', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-parse-fail', { description: 'No id', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-parse-fail', 'no agent id present');

      expect(manager.getByTaskId('task-parse-fail')?.asyncStatus).toBe('error');
      const last = updates[updates.length - 1];
      expect(last.asyncStatus).toBe('error');
      expect(last.result).toContain('Failed to parse agent_id');
    });

    it('moves to error when Task tool_result itself is an error', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-error', { description: 'Will fail', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-error', 'launch failed', true);

      expect(manager.getByTaskId('task-error')?.asyncStatus).toBe('error');
      const last = updates[updates.length - 1];
      expect(last.asyncStatus).toBe('error');
      expect(last.result).toBe('launch failed');
    });

    it('stays running when AgentOutputTool reports not_ready', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-running', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-running', JSON.stringify({ agent_id: 'agent-abc' }));

      const toolCall: ToolCallInfo = {
        id: 'output-not-ready',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-abc' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      const stillRunning = manager.handleAgentOutputToolResult(
        'output-not-ready',
        JSON.stringify({ retrieval_status: 'not_ready', agents: {} }),
        false
      );

      expect(stillRunning?.asyncStatus).toBe('running');
      expect(manager.getByTaskId('task-running')?.asyncStatus).toBe('running');
    });

    it('ignores unrelated tool_result when async subagent is active', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-standalone', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-standalone', JSON.stringify({ agent_id: 'agent-standalone' }));

      const unrelated = manager.handleAgentOutputToolResult(
        'non-agent-output',
        'regular tool output',
        false
      );

      expect(unrelated).toBeUndefined();
      expect(manager.getByTaskId('task-standalone')?.asyncStatus).toBe('running');
    });

    it('finalizes to completed when AgentOutputTool succeeds and extracts result', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-complete', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-complete', JSON.stringify({ agent_id: 'agent-complete' }));

      const toolCall: ToolCallInfo = {
        id: 'output-success',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-complete' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      const completed = manager.handleAgentOutputToolResult(
        'output-success',
        JSON.stringify({
          retrieval_status: 'success',
          agents: { 'agent-complete': { status: 'completed', result: 'done!' } },
        }),
        false
      );

      expect(completed?.asyncStatus).toBe('completed');
      expect(completed?.result).toBe('done!');
      expect(updates[updates.length - 1].asyncStatus).toBe('completed');
      expect(manager.getByTaskId('task-complete')).toBe(completed);
    });

    it('finalizes to error when AgentOutputTool result has isError=true', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-err', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-err', JSON.stringify({ agent_id: 'agent-err' }));

      const toolCall: ToolCallInfo = {
        id: 'output-err',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-err' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      const errored = manager.handleAgentOutputToolResult(
        'output-err',
        'agent crashed',
        true
      );

      expect(errored?.asyncStatus).toBe('error');
      expect(errored?.status).toBe('error');
      expect(errored?.result).toBe('agent crashed');
      expect(updates[updates.length - 1].asyncStatus).toBe('error');
      expect(manager.getByTaskId('task-err')).toBe(errored);
    });

    it('ignores Task results for unknown tasks', () => {
      const { manager } = createManager();

      manager.handleTaskToolResult('missing-task', 'agent_id: x');

      expect(manager.getByTaskId('missing-task')).toBeUndefined();
    });

    it('ignores AgentOutputTool when missing agentId', () => {
      const { manager } = createManager();

      manager.handleAgentOutputToolUse({
        id: 'output-1',
        name: 'AgentOutputTool',
        input: {},
        status: 'running',
        isExpanded: false,
      });

      expect(manager.isLinkedAgentOutputTool('output-1')).toBe(false);
    });

    it('ignores AgentOutputTool when referencing unknown agent', () => {
      const { manager } = createManager();

      manager.handleAgentOutputToolUse({
        id: 'output-unknown',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-x' },
        status: 'running',
        isExpanded: false,
      });

      expect(manager.isLinkedAgentOutputTool('output-unknown')).toBe(false);
    });

    it('handles TaskOutput with task_id parameter (SDK format)', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-sdk', { description: 'SDK test', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-sdk', JSON.stringify({ agent_id: 'agent-sdk-123' }));

      const toolCall: ToolCallInfo = {
        id: 'taskoutput-1',
        name: 'TaskOutput',
        input: { task_id: 'agent-sdk-123' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      expect(manager.isLinkedAgentOutputTool('taskoutput-1')).toBe(true);

      const completed = manager.handleAgentOutputToolResult(
        'taskoutput-1',
        JSON.stringify({
          retrieval_status: 'success',
          agents: { 'agent-sdk-123': { status: 'completed', result: 'task_id works!' } },
        }),
        false
      );

      expect(completed?.asyncStatus).toBe('completed');
      expect(completed?.result).toBe('task_id works!');
      expect(updates[updates.length - 1].asyncStatus).toBe('completed');
    });

    it('consumes each output request but only the first terminal output changes the task', () => {
      const { manager, updates } = createManager();
      manager.handleTaskToolUse('task-done', { description: 'Background', run_in_background: true }, createParent());
      manager.handleTaskToolResult('task-done', JSON.stringify({ agent_id: 'agent-done' }));
      for (const id of ['output-first', 'output-late']) {
        manager.handleAgentOutputToolUse({
          id, name: 'AgentOutputTool', input: { agent_id: 'agent-done' }, status: 'running',
        });
        expect(manager.isLinkedAgentOutputTool(id)).toBe(true);
      }

      expect(manager.handleAgentOutputToolResult('output-first', 'finished', false))
        .toMatchObject({ asyncStatus: 'completed', result: 'finished' });
      expect(manager.isLinkedAgentOutputTool('output-first')).toBe(false);
      const published = updates.length;

      expect(manager.handleAgentOutputToolResult('output-late', 'late failure', true)).toBeUndefined();
      expect(manager.isLinkedAgentOutputTool('output-late')).toBe(false);
      expect(manager.getByTaskId('task-done')).toMatchObject({ status: 'completed', result: 'finished' });
      expect(updates).toHaveLength(published);
    });

    it('treats plain text not_ready as still running', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-plain', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-plain', JSON.stringify({ agent_id: 'agent-plain' }));

      const toolCall: ToolCallInfo = {
        id: 'output-plain',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-plain' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      const running = manager.handleAgentOutputToolResult('output-plain', 'not ready', false);
      expect(running?.asyncStatus).toBe('running');
    });

    it('treats XML-style status running as still running', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-xml', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-xml', JSON.stringify({ agent_id: 'agent-xml' }));

      const toolCall: ToolCallInfo = {
        id: 'output-xml',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-xml' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      const xmlResult = `<retrieval_status>not_ready</retrieval_status>
<task_id>agent-xml</task_id>
<task_type>local_agent</task_type>
<status>running</status>`;

      const running = manager.handleAgentOutputToolResult('output-xml', xmlResult, false);
      expect(running?.asyncStatus).toBe('running');
    });

    it('extracts first agent result when agentId is missing', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-first', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-first', JSON.stringify({ agent_id: 'agent-first' }));

      const toolCall: ToolCallInfo = {
        id: 'output-first',
        name: 'AgentOutputTool',
        input: { agent_id: 'agent-first' },
        status: 'running',
        isExpanded: false,
      };
      manager.handleAgentOutputToolUse(toolCall);

      const completed = manager.handleAgentOutputToolResult(
        'output-first',
        JSON.stringify({ retrieval_status: 'success', agents: { other: { status: 'completed', result: 'ok' } } }),
        false
      );

      expect(completed?.result).toBe('ok');
    });

    it('infers agentId from AgentOutputTool result when not linked', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-infer', { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-infer', JSON.stringify({ agent_id: 'agent-infer' }));

      const result = JSON.stringify({
        retrieval_status: 'success',
        agents: { 'agent-infer': { status: 'completed', result: 'ok' } },
      });

      const completed = manager.handleAgentOutputToolResult('unlinked', result, false);
      expect(completed?.asyncStatus).toBe('completed');
      expect(completed?.result).toBe('ok');
    });

  });

  // ============================================
  // Async Parsing Edge Cases (via public API)
  // ============================================

  describe('async parsing edge cases', () => {
    const setupLinkedAgentOutput = (
      manager: ReturnType<typeof createManager>['manager'],
      taskId: string,
      agentId: string,
      outputToolId: string
    ) => {
      const parentEl = createParent();
      manager.handleTaskToolUse(taskId, { description: 'Background', run_in_background: true }, parentEl);
      manager.handleTaskToolResult(taskId, JSON.stringify({ agent_id: agentId }));
      manager.handleAgentOutputToolUse({
        id: outputToolId,
        name: 'AgentOutputTool',
        input: { agent_id: agentId },
        status: 'running',
        isExpanded: false,
      });
    };

    // ---- still-running detection with envelope forms ----

    it('stays running with array envelope containing not_ready', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const arrayEnvelope = JSON.stringify([
        { text: JSON.stringify({ retrieval_status: 'not_ready', agents: {} }) },
      ]);
      const result = manager.handleAgentOutputToolResult('out-1', arrayEnvelope, false);
      expect(result?.asyncStatus).toBe('running');
    });

    it('stays running with object envelope containing running status', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const objectEnvelope = JSON.stringify({
        text: JSON.stringify({ retrieval_status: 'running', agents: {} }),
      });
      const result = manager.handleAgentOutputToolResult('out-1', objectEnvelope, false);
      expect(result?.asyncStatus).toBe('running');
    });

    it('finalizes when result is whitespace-only', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const result = manager.handleAgentOutputToolResult('out-1', '   ', false);
      expect(result?.asyncStatus).toBe('completed');
    });

    it('finalizes when retrieval_status is success without agents', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        JSON.stringify({ retrieval_status: 'success' }),
        false
      );
      expect(result?.asyncStatus).toBe('completed');
    });

    it('finalizes when retrieval_status is unknown', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        JSON.stringify({ retrieval_status: 'unknown' }),
        false
      );
      expect(result?.asyncStatus).toBe('completed');
    });

    it('marks error when toolUseResult has retrieval_status error', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const toolUseResult = {
        retrieval_status: 'error',
        error: 'Agent process crashed',
      };

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        '{}',
        false,
        { rawOutput: toolUseResult }
      );
      expect(result?.asyncStatus).toBe('error');
      expect(result?.result).toBe('Error: Agent process crashed');
    });

    it('marks error when retrieval_status is error without error field', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const toolUseResult = {
        retrieval_status: 'error',
      };

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        '{}',
        false,
        { rawOutput: toolUseResult }
      );
      expect(result?.asyncStatus).toBe('error');
      expect(result?.result).toBe('Error: Task retrieval failed');
    });

    it('finalizes with plain text as result when no running indicators', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-1', 'out-1');

      const result = manager.handleAgentOutputToolResult('out-1', 'plain output', false);
      expect(result?.asyncStatus).toBe('completed');
      expect(result?.result).toBe('plain output');
    });

    // ---- result extraction with envelope forms ----

    it('extracts result from array envelope', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'a', 'out-1');

      const payloadArray = JSON.stringify([
        { text: JSON.stringify({ retrieval_status: 'success', agents: { a: { result: 'R' } } }) },
      ]);
      const result = manager.handleAgentOutputToolResult('out-1', payloadArray, false);
      expect(result?.result).toBe('R');
    });

    it('extracts result from object envelope', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'a', 'out-1');

      const payloadObject = JSON.stringify({
        text: JSON.stringify({ retrieval_status: 'success', agents: { a: { status: 'completed' } } }),
      });
      const result = manager.handleAgentOutputToolResult('out-1', payloadObject, false);
      expect(result?.result).toContain('completed');
    });

    it('extracts only final assistant result from XML output payload', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'a6ac482', 'out-1');

      const outputLines = [
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'I will search first.' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'Grep', input: { pattern: 'martini' } }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Final answer: 24 matches across 6 files.' }],
          },
        }),
      ].join('\n');

      const xmlPayload = `<retrieval_status>success</retrieval_status>
<task_id>a6ac482</task_id>
<status>completed</status>
<output>
${outputLines}
</output>`;

      const result = manager.handleAgentOutputToolResult('out-1', xmlPayload, false);
      expect(result?.result).toBe('Final answer: 24 matches across 6 files.');
    });

    it('extracts final assistant result from structured toolUseResult.task.result', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-structured', 'out-1');

      const outputLines = [
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Intermediate step' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Final summary from structured result.' }],
          },
        }),
      ].join('\n');

      const structuredToolUseResult = {
        retrieval_status: 'success',
        task: {
          task_id: 'agent-structured',
          status: 'completed',
          result: outputLines,
          output: outputLines,
        },
      };

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        '{"retrieval_status":"success"}',
        false,
        { rawOutput: structuredToolUseResult }
      );
      expect(result?.result).toBe('Final summary from structured result.');
    });

    it('extracts full result from SDK toolUseResult.content array', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-sdk-content', 'out-1');

      const fullResult = 'This is the full multi-line result.\n\nLine 2 of the result.\nLine 3 with details.';
      const sdkToolUseResult = {
        status: 'completed',
        content: [
          { type: 'text', text: fullResult },
        ],
        agentId: 'agent-sdk-content',
        prompt: 'Do something',
        totalDurationMs: 5000,
        totalTokens: 1000,
        totalToolUseCount: 5,
      };

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        '{}',
        false,
        { rawOutput: sdkToolUseResult }
      );
      expect(result?.result).toBe(fullResult);
    });

    it('extracts result from SDK content array with multiple text blocks', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-multi', 'out-1');

      const sdkToolUseResult = {
        status: 'completed',
        content: [
          { type: 'text', text: 'Main result text here.' },
          { type: 'text', text: 'Second report block.' },
        ],
        agentId: 'agent-multi',
      };

      const result = manager.handleAgentOutputToolResult(
        'out-1',
        '{}',
        false,
        { rawOutput: sdkToolUseResult }
      );
      // The structured report carries no model-directed trailer; every text block is the answer.
      expect(result?.result).toBe('Main result text here.\nSecond report block.');
    });

    it('reads full output file when inline output is truncated', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-full-output', 'out-1');

      const tempDir = mkdtempSync(join(tmpdir(), 'subagent-output-'));
      const fullOutputFile = join(tempDir, 'agent.output');
      const fullOutput = [
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Recovered final answer from full output file.' }],
          },
        }),
      ].join('\n');
      writeFileSync(fullOutputFile, fullOutput, 'utf-8');

      const inlineOutput = `[Truncated. Full output: ${fullOutputFile}]`;
      const xmlPayload = `<retrieval_status>success</retrieval_status>
<task_id>agent-full-output</task_id>
<status>completed</status>
<output>
${inlineOutput}
</output>`;

      try {
        const result = manager.handleAgentOutputToolResult('out-1', xmlPayload, false);
        expect(result?.result).toBe('Recovered final answer from full output file.');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('ignores truncated full output files outside trusted temp roots', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-untrusted-output', 'out-1');

      const homeDir = process.env.HOME ?? process.cwd();
      const untrustedDir = mkdtempSync(join(homeDir, '.claudian-untrusted-'));
      const fullOutputFile = join(untrustedDir, 'agent-untrusted.output');
      const fullOutput = [
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Should not be loaded from untrusted path.' }],
          },
        }),
      ].join('\n');
      writeFileSync(fullOutputFile, fullOutput, 'utf-8');

      const inlineOutput = `[Truncated. Full output: ${fullOutputFile}]`;
      const xmlPayload = `<retrieval_status>success</retrieval_status>
<task_id>agent-untrusted-output</task_id>
<status>completed</status>
<output>
${inlineOutput}
</output>`;

      try {
        const result = manager.handleAgentOutputToolResult('out-1', xmlPayload, false);
        expect(result?.result).toBe(inlineOutput);
      } finally {
        rmSync(untrustedDir, { recursive: true, force: true });
      }
    });

    it('extracts direct result tag when present', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-x', 'out-1');

      const taggedPayload = `<status>completed</status>
<result>
Only this is the final result.
</result>`;

      const result = manager.handleAgentOutputToolResult('out-1', taggedPayload, false);
      expect(result?.result).toBe('Only this is the final result.');
    });

    it('falls back to first agent when agentId is missing from agents map', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-x', 'out-1');

      const fallback = JSON.stringify({
        retrieval_status: 'success',
        agents: { first: { status: 'completed' } },
      });
      const result = manager.handleAgentOutputToolResult('out-1', fallback, false);
      expect(result?.result).toContain('completed');
    });

    it('returns raw payload when no agents key is present', () => {
      const { manager } = createManager();
      setupLinkedAgentOutput(manager, 'task-1', 'agent-x', 'out-1');

      const noAgents = JSON.stringify({ foo: 'bar' });
      const result = manager.handleAgentOutputToolResult('out-1', noAgents, false);
      expect(result?.result).toBe(noAgents);
    });

    // ---- agent ID parsing from multiple JSON shapes ----

    it('parses camelCase agentId from task result', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'Bg', run_in_background: true }, parentEl);

      manager.handleTaskToolResult('task-1', JSON.stringify({ agentId: 'camel' }));
      expect(manager.getByTaskId('task-1')).toBeDefined();
      expect(manager.getByTaskId('task-1')?.agentId).toBe('camel');
    });

    it('parses nested data.agent_id from task result', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'Bg', run_in_background: true }, parentEl);

      manager.handleTaskToolResult('task-1', JSON.stringify({ data: { agent_id: 'nested' } }));
      expect(manager.getByTaskId('task-1')?.agentId).toBe('nested');
    });

    it('parses id field from task result', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'Bg', run_in_background: true }, parentEl);

      manager.handleTaskToolResult('task-1', JSON.stringify({ id: 'idfield' }));
      expect(manager.getByTaskId('task-1')?.agentId).toBe('idfield');
    });

    it('parses unicode-escaped agent_id from task result', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'Bg', run_in_background: true }, parentEl);

      manager.handleTaskToolResult('task-1', '{"agent\\u005fid":"escaped"}');
      expect(manager.getByTaskId('task-1')?.agentId).toBe('escaped');
    });

    it('parses nested unicode-escaped agent_id from task result', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'Bg', run_in_background: true }, parentEl);

      manager.handleTaskToolResult('task-1', '{"data": {"agent\\u005fid": "nested2"}}');
      expect(manager.getByTaskId('task-1')?.agentId).toBe('nested2');
    });

    it('transitions to error when no recognizable agent ID in task result', () => {
      const { manager, updates } = createManager();
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'Bg', run_in_background: true }, parentEl);

      manager.handleTaskToolResult('task-1', '{"foo": "bar"}');
      const last = updates[updates.length - 1];
      expect(last.asyncStatus).toBe('error');
      expect(last.result).toContain('Failed to parse agent_id');
    });
  });

  // ============================================
  // Unified Task Entry Point
  // ============================================

  describe('handleTaskToolUse', () => {
    it('returns created_sync for run_in_background=false', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      expect(manager.subagentsSpawnedThisStream).toBe(0);
      const result = manager.handleTaskToolUse(
        'task-sync',
        { prompt: 'test', run_in_background: false },
        parentEl
      );

      expect(manager.subagentsSpawnedThisStream).toBe(1);
      expect(result.action).toBe('created_sync');
      assert(result.action === 'created_sync');
      expect((result).info.id).toBe('task-sync');
      const state = manager.getSyncSubagent('task-sync');
      expect(state).toBeDefined();
      expect(state?.id).toBe('task-sync');
    });

    it('returns created_async for run_in_background=true', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      expect(manager.subagentsSpawnedThisStream).toBe(0);
      const result = manager.handleTaskToolUse(
        'task-async',
        { description: 'Background', run_in_background: true },
        parentEl
      );

      expect(manager.subagentsSpawnedThisStream).toBe(1);
      expect(result.action).toBe('created_async');
      assert(result.action === 'created_async');
      expect((result).info.id).toBe('task-async');
      expect((result).info.asyncStatus).toBe('pending');
    });

    it('upgrades buffered task to async when run_in_background=true arrives later', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      const first = manager.handleTaskToolUse(
        'task-upgrade',
        { prompt: 'test' },
        parentEl
      );
      expect(first.action).toBe('buffered');
      expect(manager.hasPendingTask('task-upgrade')).toBe(true);

      const second = manager.handleTaskToolUse(
        'task-upgrade',
        { run_in_background: true, description: 'Background' },
        parentEl
      );

      expect(second.action).toBe('created_async');
      assert(second.action === 'created_async');
      expect((second).info.id).toBe('task-upgrade');
      expect(manager.hasPendingTask('task-upgrade')).toBe(false);
    });

    it('returns label_updated for already rendered sync subagent', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      // Create sync
      manager.handleTaskToolUse('task-1', { run_in_background: false, description: 'Initial' }, parentEl);

      // Update input
      const result = manager.handleTaskToolUse('task-1', { description: 'Updated' }, parentEl);
      expect(result.action).toBe('label_updated');
    });

    it('syncs async label update to canonical SubagentInfo', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { run_in_background: true, description: 'Initial' }, parentEl);

      // Canonical info should have initial description
      expect(manager.getByTaskId('task-1')?.description).toBe('Initial');

      // Update label via streaming input
      const result = manager.handleTaskToolUse('task-1', { description: 'Updated description' }, parentEl);
      expect(result.action).toBe('label_updated');

      // Canonical info should now reflect the update
      expect(manager.getByTaskId('task-1')?.description).toBe('Updated description');
    });

    it('propagates prompt updates in label update', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { run_in_background: true, description: 'Bg', prompt: 'initial' }, parentEl);

      // Update prompt via streaming input
      manager.handleTaskToolUse('task-1', { prompt: 'full prompt text' }, parentEl);

      // Canonical info should have updated prompt
      expect(manager.getByTaskId('task-1')?.prompt).toBe('full prompt text');
    });

    it('merges buffered input and renders once content element becomes available', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      // First chunk without content target must be buffered.
      const first = manager.handleTaskToolUse('task-1', { description: 'Initial description' }, null);
      expect(first.action).toBe('buffered');
      expect(manager.hasPendingTask('task-1')).toBe(true);

      // Second chunk arrives with a content target, additional input, and confirmed mode.
      const result = manager.handleTaskToolUse(
        'task-1',
        { prompt: 'latest prompt', run_in_background: false },
        parentEl
      );

      expect(result.action).toBe('created_sync');
      assert(result.action === 'created_sync');
      expect((result).info.description).toBe('Initial description');
      expect((result).info.prompt).toBe('latest prompt');
      expect(manager.hasPendingTask('task-1')).toBe(false);
    });

  });

  // ============================================
  // Pending Task Resolution
  // ============================================

  describe('resolvePendingTask', () => {
    it('returns null for unknown tool id', () => {
      const { manager } = createManager();

      const result = manager.resolvePendingTask('unknown');
      expect(result).toBeNull();
    });

    it('renders buffered sync task and increments counter', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, null);

      const result = manager.resolvePendingTask('task-1', parentEl);
      expect(result).not.toBeNull();
      expect(result?.mode).toBe('sync');
      expect(manager.hasPendingTask('task-1')).toBe(false);
      expect(manager.subagentsSpawnedThisStream).toBe(1);
    });

    it('resolves a task when its child arrives without a content element', () => {
      const { manager } = createManager();

      // Buffer with null parentEl (no content element)
      manager.handleTaskToolUse('task-1', { prompt: 'test' }, null);
      expect(manager.hasPendingTask('task-1')).toBe(true);

      const result = manager.resolvePendingTask('task-1');
      expect(result).toMatchObject({ mode: 'sync', info: { id: 'task-1', prompt: 'test' } });
      expect(manager.hasPendingTask('task-1')).toBe(false);
      expect(manager.subagentsSpawnedThisStream).toBe(1);
    });

    it('renders buffered async task with parentEl override', () => {
      const { manager } = createManager();
      const overrideEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, null);
      expect(manager.hasPendingTask('task-1')).toBe(true);
      const result = manager.handleTaskToolUse('task-1', { run_in_background: true }, overrideEl);
      expect(result).toMatchObject({ action: 'created_async', info: { prompt: 'test' } });
    });

    it('records the task even when its card cannot render', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      vi.spyOn(parentEl, 'createDiv').mockImplementationOnce(() => { throw new Error('DOM error'); });

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, null);
      expect(manager.subagentsSpawnedThisStream).toBe(0);

      const result = manager.resolvePendingTask('task-1', parentEl);
      expect(result).toMatchObject({ mode: 'sync', info: { id: 'task-1' } });
      expect(manager.getSyncSubagent('task-1')).toBe(result?.info);
      expect(manager.subagentsSpawnedThisStream).toBe(1);
    });
  });

  describe('resolvePendingTaskFromTaskResult', () => {
    it('returns null for unknown tool id', () => {
      const { manager } = createManager();
      const result = manager.resolvePendingTaskFromTaskResult('unknown', 'ok', false);
      expect(result).toBeNull();
    });

    it('infers async from agent_id markers when mode is still unknown', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        '{"agent_id":"agent-123"}',
        false
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('async');
      expect(manager.hasPendingTask('task-1')).toBe(false);
    });

    it('infers async from structured task-result content when mode is still unknown', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        [{ type: 'text', text: '{"agent_id":"agent-structured"}' }],
        false
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('async');
      expect(manager.hasPendingTask('task-1')).toBe(false);
    });

    it('falls back to sync when no async evidence is present', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        '{"foo":"bar"}',
        false
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('sync');
      expect(manager.getSyncSubagent('task-1')).toBeDefined();
    });

    it('keeps explicit async mode without task-result markers when no view exists', () => {
      const { manager } = createManager();
      const result = manager.handleTaskToolUse('task-1', { prompt: 'test', run_in_background: true }, null);
      expect(result).toMatchObject({ action: 'created_async', info: { mode: 'async' } });
      manager.handleTaskToolResult('task-1', '{"foo":"bar"}', false);
      expect(manager.getByTaskId('task-1')).toMatchObject({ mode: 'async', status: 'error' });
    });

    it('infers async from toolUseResult markers when task-result text has no agent id', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        'Launching task...',
        false,
        parentEl,
        { rawOutput: {
          isAsync: true,
          status: 'async_launched',
          agentId: 'agent-xyz',
        } }
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('async');
    });

    it('treats completed toolUseResult metadata with agentId as sync when mode is unknown', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        '{}',
        false,
        parentEl,
        { rawOutput: {
          status: 'completed',
          agentId: 'agent-sync',
          content: [
            { type: 'text', text: 'Full sync result.' },
            { type: 'text', text: 'agentId: agent-sync' },
          ],
        } }
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('sync');
      expect(manager.getSyncSubagent('task-1')).toBeDefined();
      expect(manager.isPendingAsyncTask('task-1')).toBe(false);
    });

    it('treats stringified completed task metadata with agentId as sync when mode is unknown', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      const completedToolUseResult = {
        status: 'completed',
        agentId: 'agent-sync',
      };

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        JSON.stringify(completedToolUseResult, null, 2),
        false,
        parentEl,
        { rawOutput: completedToolUseResult },
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('sync');
      expect(manager.getSyncSubagent('task-1')).toBeDefined();
      expect(manager.isPendingAsyncTask('task-1')).toBe(false);
    });

    it('treats sync result text with agentId metadata as sync when mode is unknown', () => {
      const { manager } = createManager();
      const parentEl = createParent();
      const completedToolUseResult = {
        status: 'completed',
        agentId: 'agent-sync',
        content: [
          { type: 'text', text: 'Full sync result.' },
          { type: 'text', text: 'agentId: agent-sync\n<usage>total_tokens: 500</usage>' },
        ],
      };

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        'Full sync result.\nagentId: agent-sync\n<usage>total_tokens: 500</usage>',
        false,
        parentEl,
        { rawOutput: completedToolUseResult },
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('sync');
      expect(manager.getSyncSubagent('task-1')).toBeDefined();
      expect(manager.isPendingAsyncTask('task-1')).toBe(false);
    });

    it('resolves to sync on errored task result when mode is unknown', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { prompt: 'test' }, parentEl);
      const result = manager.resolvePendingTaskFromTaskResult(
        'task-1',
        '{"agent_id":"agent-123"}',
        true
      );

      expect(result).not.toBeNull();
      expect(result?.mode).toBe('sync');
    });
  });

  // ============================================
  // Sync Subagent Operations
  // ============================================

  describe('sync subagent operations', () => {

    it('returns null when finalizing nonexistent subagent', () => {
      const { manager } = createManager();

      const info = manager.finalizeSyncSubagent('nonexistent', 'done', false);
      expect(info).toBeNull();
    });

    it('ignores tool call for nonexistent subagent', () => {
      const { manager, updates } = createManager();

      manager.addSyncToolCall('nonexistent', {
        id: 'tc-1',
        name: 'Read',
        input: {},
        status: 'running',
        isExpanded: false,
      });

      expect(manager.getSyncSubagent('nonexistent')).toBeUndefined();
      expect(updates).toEqual([]);
    });
  });

  // ============================================
  // Async Error Resolution (resolveAsyncError)
  // ============================================

  describe('resolveAsyncError via handleAgentOutputToolResult', () => {
    function setupRunningSubagent(manager: SubagentManager) {
      const parentEl = createParent();
      manager.handleTaskToolUse('task-1', { description: 'BG', run_in_background: true }, parentEl);
      manager.handleTaskToolResult('task-1', JSON.stringify({ agent_id: 'agent-1' }));
      manager.handleAgentOutputToolUse({
        id: 'output-1', name: 'AgentOutput',
        input: { task_id: 'agent-1' }, status: 'running', isExpanded: false,
      });
    }

    it('marks completed when toolUseResult.status is "completed" even if chunk isError is true', () => {
      const { manager, updates } = createManager();
      setupRunningSubagent(manager);

      manager.handleAgentOutputToolResult(
        'output-1', 'result text', true,
        { rawOutput: { status: 'completed', content: [{ type: 'text', text: 'Done' }] } }
      );

      const final = updates[updates.length - 1];
      expect(final.asyncStatus).toBe('completed');
      expect(final.status).toBe('completed');
    });

    it('marks completed when toolUseResult.retrieval_status is "success" even if chunk isError is true', () => {
      const { manager, updates } = createManager();
      setupRunningSubagent(manager);

      manager.handleAgentOutputToolResult(
        'output-1', 'result text', true,
        { rawOutput: { retrieval_status: 'success', result: 'All good' } }
      );

      const final = updates[updates.length - 1];
      expect(final.asyncStatus).toBe('completed');
    });

    it('marks error when toolUseResult.retrieval_status is "error" even if chunk isError is false', () => {
      const { manager, updates } = createManager();
      setupRunningSubagent(manager);

      manager.handleAgentOutputToolResult(
        'output-1', 'result text', false,
        { rawOutput: { retrieval_status: 'error', error: 'Agent crashed' } }
      );

      const final = updates[updates.length - 1];
      expect(final.asyncStatus).toBe('error');
    });

    it('falls back to chunk isError when toolUseResult has no status fields', () => {
      const { manager, updates } = createManager();
      setupRunningSubagent(manager);

      manager.handleAgentOutputToolResult('output-1', 'result text', true, { rawOutput: { foo: 'bar' } });

      const final = updates[updates.length - 1];
      expect(final.asyncStatus).toBe('error');
    });

    it('falls back to chunk isError when no toolUseResult is provided', () => {
      const { manager, updates } = createManager();
      setupRunningSubagent(manager);

      manager.handleAgentOutputToolResult('output-1', 'result text', false);

      const final = updates[updates.length - 1];
      expect(final.asyncStatus).toBe('completed');
    });
  });

  // ============================================
  // Lifecycle
  // ============================================

  describe('lifecycle', () => {
    it('resets spawned count', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-1', { run_in_background: false }, parentEl);
      expect(manager.subagentsSpawnedThisStream).toBe(1);

      manager.resetSpawnedCount();
      expect(manager.subagentsSpawnedThisStream).toBe(0);
    });

    it('resets streaming state clears sync maps and pending tasks', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-sync', { run_in_background: false }, parentEl);
      manager.handleTaskToolUse('task-pending', { prompt: 'test' }, null);

      expect(manager.getSyncSubagent('task-sync')).toBeDefined();
      expect(manager.hasPendingTask('task-pending')).toBe(true);

      manager.resetStreamingState();

      expect(manager.getSyncSubagent('task-sync')).toBeUndefined();
      expect(manager.hasPendingTask('task-pending')).toBe(false);
    });

    it('clears all state', () => {
      const { manager } = createManager();
      const parentEl = createParent();

      manager.handleTaskToolUse('task-async', { description: 'Background', run_in_background: true }, parentEl);

      manager.clear();
      expect(manager.getByTaskId('task-async')).toBeUndefined();
      expect(manager.isPendingAsyncTask('task-async')).toBe(false);
    });

  });
});

it('keeps the session record\'s agent id over a spawn result\'s catalog name', () => {
  const { manager } = createManager();
  const spawn: ToolCallInfo = { id: 'spawn', name: 'spawn_agent', input: { description: 'Review' }, status: 'running' };
  const tools = [spawn];
  // DeepSeek publishes the child session before the spawn result, which names the catalog entry.
  manager.applySessionUpdate({
    id: 'spawn', agentId: 'child-session', lifecycleSource: 'session', description: 'Review',
    mode: 'async', status: 'running', isExpanded: false, toolCalls: [],
  });
  manager.handleLifecycleResult(spawn, 'started subagent agent-1', false, tools, deepseekSubagentAdapter);
  expect(spawn.subagent?.agentId).toBe('child-session');
});

describe('what each record change means for the task list', () => {
  const watch = () => {
    const { manager } = createManager();
    const changes: string[] = [];
    manager.onRecordsChanged(scope => changes.push(scope));
    return { manager, changes, take: () => changes.splice(0) };
  };
  const childTool = (status: ToolCallInfo['status'], result?: string): ToolCallInfo => ({
    id: 'child-read', name: 'Read', input: { file_path: 'a.md' }, status, ...(result ? { result } : {}),
  });

  it('lists a new agent, a rename and its end, and keeps its child tools and progress to its history', () => {
    const { manager, take } = watch();
    manager.handleTaskToolUse('task', { description: 'Survey', run_in_background: false }, createParent());
    expect(take()).toContain('list');
    manager.handleTaskToolUse('task', { description: 'Survey docs' }, null);
    expect(take()).toContain('list');

    manager.addSyncToolCall('task', childTool('running'));
    manager.updateSyncToolResult('task', 'child-read', childTool('completed', 'chunk 1'));
    manager.updateSyncToolResult('task', 'child-read', childTool('completed', 'chunk 1 chunk 2'));
    manager.applyProgress({ toolCallId: 'task', summary: 'Reading', toolUses: 1 });
    expect(take()).toEqual(['activity', 'activity', 'activity', 'activity']);

    manager.finalizeSyncSubagent('task', 'Done', false);
    expect(take()).toContain('list');
  });

  it('lists an agent whose mode is still unknown, since it already runs', () => {
    const { manager, take } = watch();
    manager.handleTaskToolUse('task', { description: 'Survey' }, createParent());
    expect(manager.isTracking('task')).toBe(true);
    expect(take()).toContain('list');
  });

  it('lists a background agent once its native id arrives and when its completion lands', () => {
    const { manager, take } = watch();
    manager.handleTaskToolUse('task', { description: 'Background', run_in_background: true }, createParent());
    take();
    manager.handleAsyncSubagentCompletion({
      type: 'async_subagent_completion', providerSessionId: 's', taskId: 'native', toolUseId: 'task', status: 'completed', result: 'Done',
    });
    expect(take()).toContain('list');
  });

  it('lists an input update that can change the facts its row shows', () => {
    const { manager, take } = watch();
    const call: ToolCallInfo = { id: 'task', name: 'Agent', input: { description: 'Survey', run_in_background: false }, status: 'running' };
    const state = new ChatState();
    state.messages = [{ id: 'a', role: 'assistant', content: '', timestamp: 0, toolCalls: [call] }];
    manager.readToolCallsFrom(id => state.findToolCall(id));
    manager.handleTaskToolUse('task', call.input, createParent());
    take();
    call.input = { ...call.input, subagent_type: 'Explore' };
    manager.handleTaskToolUse('task', call.input, null);
    expect(take()).toContain('list');
  });

  it('says a background agent stopped when its stop reports no result', () => {
    const { manager } = watch();
    manager.handleTaskToolUse('task', { description: 'Background', run_in_background: true }, createParent());
    const info = manager.handleAsyncSubagentCompletion({ type: 'async_subagent_completion', providerSessionId: 's', taskId: 'n', toolUseId: 'task', status: 'cancelled' });
    expect(info).toMatchObject({ status: 'cancelled', result: 'Background task stopped.' });
  });

  it('words the result an ended background agent did not report in the UI\'s language', () => {
    setLocale('de');
    try {
      const { manager } = watch();
      manager.handleTaskToolUse('task', { description: 'Background', run_in_background: true }, createParent());
      const info = manager.handleAsyncSubagentCompletion({ type: 'async_subagent_completion', providerSessionId: 's', taskId: 'n', toolUseId: 'task', status: 'cancelled' });
      expect(info?.result).toBe('Hintergrundaufgabe gestoppt.');
    } finally {
      setLocale('en');
    }
  });

  it('lists the change when a reset stops tracking a running lifecycle agent', () => {
    const { manager, take } = watch();
    const spawn: ToolCallInfo = { id: 'spawn', name: 'spawn_agent', input: { message: 'Explore' }, status: 'running' };
    manager.updateLifecycleSpawn(spawn, [spawn], codexSubagentLifecycleAdapter, createParent());
    expect(manager.isTracking('spawn')).toBe(true);
    take();
    manager.resetLifecycleState();
    expect(manager.isTracking('spawn')).toBe(false);
    expect(take()).toContain('list');
  });

  it('lists a Codex spawn settled by a later wait', () => {
    const { manager, take } = watch();
    const spawn: ToolCallInfo = { id: 'spawn', name: 'spawn_agent', input: { message: 'Explore' }, status: 'running' };
    const wait: ToolCallInfo = { id: 'wait', name: 'wait_agent', input: { targets: ['thread-1'] }, status: 'running' };
    const tools = [spawn, wait];
    manager.updateLifecycleSpawn(spawn, tools, codexSubagentLifecycleAdapter, createParent());
    manager.handleLifecycleResult(spawn, '{"agent_id":"thread-1"}', false, tools, codexSubagentLifecycleAdapter);
    expect(take()).toContain('list');
    manager.handleLifecycleResult(wait, '{"status":{"thread-1":{"completed":"Found it"}}}', false, tools, codexSubagentLifecycleAdapter);
    expect(take()).toContain('list');
    expect(spawn.subagent?.status).toBe('completed');
  });
});

describe('the transcript call a task\'s card shows', () => {
  it('does not serialize its task\'s input on each update', () => {
    const { manager } = createManager();
    const state = new ChatState();
    let enumerated = 0;
    // Serializing walks the input's keys; reading a field does not.
    const input = new Proxy<Record<string, unknown>>({ description: 'Survey', prompt: 'Look', run_in_background: false }, {
      ownKeys: target => { enumerated++; return Reflect.ownKeys(target); },
    });
    const call: ToolCallInfo = { id: 'task', name: 'Agent', input, status: 'running' };
    state.messages = [{ id: 'reply', role: 'assistant', content: '', timestamp: 0, toolCalls: [call] }];
    manager.readToolCallsFrom(id => state.findToolCall(id));
    const parent = createParent();
    manager.handleTaskToolUse('task', call.input, parent);
    enumerated = 0;

    for (let index = 0; index < 10; index++) {
      manager.addSyncToolCall('task', { id: `child-${index}`, name: 'Read', input: { file_path: `${index}.md` }, status: 'completed' });
    }
    expect(enumerated).toBe(0);
    expect(parent.querySelector('[data-tool-id="task"] .claudian-tool-summary')?.textContent).toBe('Survey');
  });

  it('reads the call without walking the transcript on each update of its task', () => {
    const { manager } = createManager();
    const state = new ChatState();
    let walked = 0;
    // Earlier replies count each read of their calls, as a walk over the transcript makes.
    const earlier = Array.from({ length: 20 }, (_, index): ChatMessage => {
      const toolCalls: ToolCallInfo[] = [{ id: `old-${index}`, name: 'Read', input: {}, status: 'completed' }];
      const message: ChatMessage = { id: `m-${index}`, role: 'assistant', content: '', timestamp: 0 };
      return Object.defineProperty(message, 'toolCalls', { enumerable: true, get: () => { walked++; return toolCalls; } });
    });
    const call: ToolCallInfo = { id: 'task', name: 'Agent', input: { description: 'Survey', prompt: 'Look', run_in_background: false }, status: 'running' };
    state.messages = [...earlier, { id: 'reply', role: 'assistant', content: '', timestamp: 0, toolCalls: [call] }];
    manager.readToolCallsFrom(id => state.findToolCall(id));
    const parent = createParent();
    manager.handleTaskToolUse('task', call.input, parent);
    walked = 0;

    // The provider refines the call's input in place while the agent works.
    call.input = { ...call.input, description: 'Survey the docs' };
    for (let index = 0; index < 10; index++) {
      manager.addSyncToolCall('task', { id: `child-${index}`, name: 'Read', input: { file_path: `${index}.md` }, status: 'completed' });
    }
    expect(walked).toBe(0);
    expect(parent.querySelector('[data-tool-id="task"] .claudian-tool-summary')?.textContent).toBe('Survey the docs');
  });
});
