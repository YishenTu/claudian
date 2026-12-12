/** @vitest-environment jsdom */
import '@/providers';

import { deferred } from '@test/helpers/async';

import { TOOL_SUBAGENT } from '@/core/tools/toolNames';
import type { SubagentInfo } from '@/core/types';
import {
  AsyncSubagentHistoryRecovery,
  type AsyncSubagentHistoryRecoveryDeps,
} from '@/features/chat/rendering/subagents/AsyncSubagentHistoryRecovery';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { ChatState } from '@/features/chat/state/ChatState';
import { SubagentStreamRouter } from '@/features/chat/turns/SubagentStreamRouter';

function createHarness() {
  const state = new ChatState({});
  const messagesEl = document.createElement('div');
  const subagentManager = Object.assign(new SubagentManager(() => undefined), {
    handleAsyncSubagentCompletion: vi.fn<SubagentManager['handleAsyncSubagentCompletion']>().mockReturnValue(undefined),
    getByTaskId: vi.fn<SubagentManager['getByTaskId']>().mockReturnValue(undefined),
    refreshAsyncSubagent: vi.fn<SubagentManager['refreshAsyncSubagent']>(),
  });
  const session = { providerSessionId: 'session-1' };
  const indicator = { show: vi.fn() };
  const historyRecovery: AsyncSubagentHistoryRecoveryDeps = {
    subagentManager,
    getProviderId: () => 'claude',
    getProviderSessionId: () => session.providerSessionId,
    loadSubagentFinalResult: vi.fn().mockResolvedValue(null),
    loadSubagentToolCalls: vi.fn().mockResolvedValue([]),
    enqueueBackgroundWork: work => work(),
    persistConversation: vi.fn().mockResolvedValue(undefined),
  };
  const recovery = new AsyncSubagentHistoryRecovery(historyRecovery);
  const router = new SubagentStreamRouter({
    state,
    subagentManager,
    getMessagesEl: () => messagesEl,
    getProviderId: () => 'claude',
    asyncSubagentHistoryRecovery: recovery,
    tools: { flush: vi.fn(), flushBefore: vi.fn(), detach: vi.fn(), remove: vi.fn() },
    indicator,
  });
  return { session, indicator, historyRecovery, recovery, router, state, subagentManager };
}

describe('SubagentStreamRouter', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    harness = createHarness();
  });

  afterEach(() => {
    harness.recovery.dispose();
    vi.useRealTimers();
  });

  describe('onAsyncSubagentStateChange', () => {
    it('should update subagent in messages', () => {
      const subagent: SubagentInfo = { id: 'task-1', description: 'test', status: 'completed', result: 'done', isExpanded: false, toolCalls: [] };
      harness.state.messages = [{
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        toolCalls: [{
          id: 'task-1',
          name: TOOL_SUBAGENT,
          input: { description: 'test' },
          status: 'running',
          subagent: { id: 'task-1', description: 'test', status: 'running', isExpanded: false, toolCalls: [] },
        }],
      }];

      harness.router.onAsyncSubagentStateChange(subagent);

      const taskTool = harness.state.messages[0].toolCalls![0];
      expect(taskTool.status).toBe('completed');
      expect(taskTool.subagent?.status).toBe('completed');
      expect(taskTool.subagent?.result).toBe('done');
    });

    it('settles the call of an async subagent a stop ended, rather than leaving it running', () => {
      harness.state.messages = [{
        id: 'a1', role: 'assistant', content: '', timestamp: Date.now(),
        toolCalls: [{ id: 'task-1', name: TOOL_SUBAGENT, input: { description: 'test' }, status: 'running' }],
      }];
      harness.router.onAsyncSubagentStateChange({
        id: 'task-1', description: 'test', status: 'cancelled', asyncStatus: 'cancelled', isExpanded: false, toolCalls: [], result: 'Stopped',
      });
      const taskTool = harness.state.messages[0].toolCalls![0];
      expect(taskTool.status).toBe('error');
      expect(taskTool.subagent?.status).toBe('cancelled');
    });

    it('should not crash when subagent not found in messages', () => {
      const subagent: SubagentInfo = { id: 'unknown', description: 'test', status: 'completed', isExpanded: false, toolCalls: [] };
      harness.state.messages = [{
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        toolCalls: [{
          id: 'task-1',
          name: TOOL_SUBAGENT,
          input: { description: 'test' },
          status: 'running',
        }],
      }];

      expect(() => harness.router.onAsyncSubagentStateChange(subagent)).not.toThrow();
      expect(harness.state.messages[0].toolCalls![0].status).toBe('running');
    });
  });

  describe('handleAsyncSubagentCompletion', () => {
    it('recovers transcript-backed async subagent tools and final result', async () => {
      const completedSubagent: SubagentInfo = {
        agentId: 'agent-1',
        asyncStatus: 'completed',
        id: 'task-1',
        description: 'Background task',
        mode: 'async',
        status: 'completed',
        isExpanded: false, toolCalls: [],
      };
      const completion = {
        type: 'async_subagent_completion' as const,
        providerSessionId: 'session-1',
        taskId: 'agent-1',
        toolUseId: 'task-1',
        status: 'completed' as const,
        result: 'Final result',
      };
      harness.subagentManager.handleAsyncSubagentCompletion.mockReturnValueOnce(completedSubagent);
      harness.subagentManager.getByTaskId.mockReturnValue(completedSubagent);
      vi.mocked(harness.historyRecovery.loadSubagentToolCalls).mockResolvedValueOnce([{
        id: 'nested-tool',
        input: { path: 'README.md' },
        isExpanded: false,
        name: 'Read',
        status: 'completed',
      }]);
      vi.mocked(harness.historyRecovery.loadSubagentFinalResult)
        .mockResolvedValueOnce('Recovered final result');

      await expect(harness.router.handleAsyncSubagentCompletion(completion)).resolves.toBe(true);

      expect(harness.subagentManager.handleAsyncSubagentCompletion).toHaveBeenCalledWith(completion);
      expect(harness.historyRecovery.loadSubagentToolCalls).toHaveBeenCalledWith({
        providerId: 'claude',
        providerSessionId: 'session-1',
        subagentId: 'agent-1',
      });
      expect(harness.historyRecovery.loadSubagentFinalResult).toHaveBeenCalledWith({
        providerId: 'claude',
        providerSessionId: 'session-1',
        subagentId: 'agent-1',
      });
      expect(completedSubagent.toolCalls).toEqual([
        expect.objectContaining({
          id: 'nested-tool',
          input: { path: 'README.md' },
        }),
      ]);
      expect(completedSubagent).toMatchObject({
        result: 'Recovered final result',
      });
      expect(harness.subagentManager.refreshAsyncSubagent).toHaveBeenCalledWith(completedSubagent);
      expect(harness.indicator.show).toHaveBeenCalled();
    });

    it('recovers the tools a stopped async subagent ran', async () => {
      const stopped: SubagentInfo = {
        agentId: 'agent-1', asyncStatus: 'cancelled', id: 'task-1', description: 'Background task',
        mode: 'async', status: 'cancelled', isExpanded: false, toolCalls: [],
      };
      harness.subagentManager.handleAsyncSubagentCompletion.mockReturnValueOnce(stopped);
      harness.subagentManager.getByTaskId.mockReturnValue(stopped);
      vi.mocked(harness.historyRecovery.loadSubagentToolCalls).mockResolvedValueOnce([
        { id: 'nested-tool', input: { path: 'README.md' }, isExpanded: false, name: 'Read', status: 'completed' },
      ]);
      vi.mocked(harness.historyRecovery.loadSubagentFinalResult).mockResolvedValueOnce('Stopped early');
      await harness.router.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion', providerSessionId: 'session-1', taskId: 'agent-1', toolUseId: 'task-1', status: 'cancelled',
      });
      expect(stopped.toolCalls.map(tool => tool.id)).toEqual(['nested-tool']);
    });

    it('bounds final-result retries and fences a replaced provider session', async () => {
      const completedSubagent: SubagentInfo = {
        agentId: 'agent-1',
        asyncStatus: 'completed',
        description: 'Background task',
        id: 'task-1',
        mode: 'async',
        result: 'Notification fallback',
        status: 'completed',
        isExpanded: false, toolCalls: [],
      };
      harness.subagentManager.handleAsyncSubagentCompletion.mockReturnValueOnce(completedSubagent);
      harness.subagentManager.getByTaskId.mockReturnValue(completedSubagent);
      vi.mocked(harness.historyRecovery.loadSubagentFinalResult).mockResolvedValue(null);

      await harness.router.handleAsyncSubagentCompletion({
        providerSessionId: 'session-1',
        status: 'completed',
        taskId: 'agent-1',
        toolUseId: 'task-1',
        type: 'async_subagent_completion',
      });
      harness.session.providerSessionId = 'session-2';
      await vi.advanceTimersByTimeAsync(10_000);

      expect(harness.historyRecovery.loadSubagentFinalResult).toHaveBeenCalledTimes(1);
      expect(completedSubagent.result).toBe('Notification fallback');
      expect(harness.subagentManager.refreshAsyncSubagent).not.toHaveBeenCalled();
    });

    it('does not restart recovery when a history read finishes after shutdown', async () => {
      const task: SubagentInfo = {
        id: 'task', agentId: 'agent', mode: 'async', status: 'completed',
        description: 'Finished', isExpanded: false, toolCalls: [],
      };
      harness.subagentManager.getByTaskId.mockReturnValue(task);
      const reading = deferred();
      const result = deferred<string | null>();
      vi.mocked(harness.historyRecovery.loadSubagentFinalResult).mockImplementationOnce(() => {
        reading.resolve();
        return result.promise;
      });
      const recovery = harness.recovery.recover(task);
      await reading.promise;
      harness.recovery.dispose();
      result.resolve(null);
      await recovery;
      await vi.runAllTimersAsync();
      expect(harness.historyRecovery.loadSubagentFinalResult).toHaveBeenCalledTimes(1);
    });

    it('does not schedule transcript retries when the provider has no recovery service', async () => {
      const completedSubagent: SubagentInfo = {
        agentId: 'agent-1',
        asyncStatus: 'completed',
        description: 'Background task',
        id: 'task-1',
        mode: 'async',
        result: 'Notification result',
        status: 'completed',
        isExpanded: false, toolCalls: [],
      };
      harness.subagentManager.handleAsyncSubagentCompletion.mockReturnValueOnce(completedSubagent);
      harness.subagentManager.getByTaskId.mockReturnValue(completedSubagent);
      vi.mocked(harness.historyRecovery.loadSubagentToolCalls).mockResolvedValue(undefined);
      vi.mocked(harness.historyRecovery.loadSubagentFinalResult).mockResolvedValue(undefined);

      await harness.router.handleAsyncSubagentCompletion({
        providerSessionId: 'session-1',
        status: 'completed',
        taskId: 'agent-1',
        toolUseId: 'task-1',
        type: 'async_subagent_completion',
      });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(harness.historyRecovery.loadSubagentToolCalls).toHaveBeenCalledTimes(1);
      expect(harness.historyRecovery.loadSubagentFinalResult).not.toHaveBeenCalled();
      expect(completedSubagent.result).toBe('Notification result');
      expect(harness.subagentManager.refreshAsyncSubagent).not.toHaveBeenCalled();
    });

    it('reports an unmatched normalized async completion without provider-native recovery', async () => {
      await expect(harness.router.handleAsyncSubagentCompletion({
        type: 'async_subagent_completion',
        providerSessionId: 'session-1',
        taskId: 'agent-missing',
        toolUseId: 'task-missing',
        status: 'completed',
      })).resolves.toBe(false);

      expect(harness.subagentManager.handleAsyncSubagentCompletion).toHaveBeenCalledTimes(1);
      expect(harness.historyRecovery.loadSubagentToolCalls).not.toHaveBeenCalled();
      expect(harness.indicator.show).not.toHaveBeenCalled();
    });
  });
});
