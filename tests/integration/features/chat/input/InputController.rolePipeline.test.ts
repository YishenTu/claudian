/** @vitest-environment jsdom */
import '@/providers';

import type { FakeRun } from '@test/helpers/ChatExecutionHarness';
import { createFixture } from '@test/helpers/ChatInputHarness';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createRolesFake, roleRecord } from '@test/helpers/features/chat/RolesFake';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import type { ProviderId } from '@/core/providers/types';
import type { ResponderBaselineSnapshot } from '@/features/chat/input/InputController';
import { t } from '@/i18n/i18n';

afterEach(() => {
  vi.restoreAllMocks();
});

async function createPipelineFixture(options: {
  isMultiAgentModeEnabled?: () => boolean;
} = {}) {
  const roles = createRolesFake([
    roleRecord({
      id: 'role-ideator',
      name: '点子王',
      instructions: 'Ideate bold angles.',
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
    }),
    roleRecord({
      id: 'role-validator',
      name: 'X交叉验证',
      instructions: 'Challenge trends.',
      providerId: 'codex',
      model: 'openai-codex/gpt-5.5',
    }),
    roleRecord({
      id: 'role-manager',
      name: '总管',
      instructions: 'Consolidate final output.',
      providerId: 'opencode',
      model: 'kimi-k3.1',
    }),
  ]);

  let currentProviderId: ProviderId = 'opencode';
  let currentModel = 'kimi-k3.1';
  let currentRoleId: string | null = null;
  const baseTime = testDate().getTime();
  let conversation = conversationRecord('conversation-1', {
    title: 'Pipeline session',
    providerId: currentProviderId,
    selectedModel: currentModel,
    segments: [],
  });

  const switchCalls: string[] = [];
  const restoredBaselines: ResponderBaselineSnapshot[] = [];
  const fixture = await createFixture({
    getTabProviderId: () => currentProviderId,
    isMultiAgentModeEnabled: options.isMultiAgentModeEnabled,
    captureResponderBaseline: () => ({
      providerId: currentProviderId,
      model: currentModel,
      roleId: currentRoleId,
    }),
    restoreResponderBaseline: async (baseline) => {
      restoredBaselines.push(baseline);
      currentProviderId = baseline.providerId;
      currentModel = baseline.model;
      currentRoleId = baseline.roleId;
      return true;
    },
    applyInlineRole: async (roleId: string) => {
      switchCalls.push(roleId);
      const role = roles.get(roleId);
      if (!role) return false;
      const nextSegments = role.providerId !== currentProviderId && fixture.state.messages.length > 0
        ? [
            ...(conversation.segments ?? []),
            {
              providerId: currentProviderId,
              sessionId: conversation.sessionId ?? null,
              selectedModel: conversation.selectedModel,
              roleId: conversation.roleId,
              startedAt: baseTime,
              endedAt: baseTime + 1000,
            },
          ]
        : (conversation.segments ?? []);
      currentProviderId = role.providerId;
      currentModel = role.model;
      currentRoleId = role.id;
      conversation = {
        ...conversation,
        providerId: role.providerId,
        selectedModel: role.model,
        roleId: role.id,
        segments: nextSegments,
      };
      return true;
    },
  });

  vi.spyOn(fixture.plugin.roles, 'list').mockImplementation(() => roles.list());
  vi.spyOn(fixture.plugin.roles, 'get').mockImplementation(id => roles.get(id));
  fixture.plugin.settings.providerConfigs = {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  };
  fixture.plugin.getConversationMetadata.mockImplementation(() => conversation);
  vi.spyOn(fixture.plugin, 'getConversationSummary').mockImplementation(() => ({
    ...conversation,
    segmentCount: conversation.segments?.length,
  }));

  return {
    fixture,
    conversation,
    switchCalls,
    restoredBaselines,
    roles,
    setStoredRole: (roleId?: string) => {
      conversation = { ...conversation, roleId };
    },
    getResponderState: () => ({ providerId: currentProviderId, model: currentModel, roleId: currentRoleId }),
  };
}

describe('InputController multi-role auto-relay pipeline', () => {
  it('chains 3 @role stages sequentially inside one conversation and injects prior segment context', async () => {
    const { fixture, switchCalls } = await createPipelineFixture();
    const submittedTexts: string[] = [];
    const relayContexts: Array<string | undefined> = [];
    let heldStage1Run: FakeRun | null = null;

    fixture.native.respond.mockImplementation(run => {
      const idx = submittedTexts.length;
      const request = fixture.native.requests[idx];
      submittedTexts.push(request.input.filter(part => part.type === 'text').map(part => part.text).join(''));
      relayContexts.push(request.context?.priorConversationContext);
      run.emit({ type: 'turn_started', accepted: true });
      run.emit({
        type: 'text_delta',
        text: `Stage ${idx + 1} output`,
      });
      if (idx === 0) {
        heldStage1Run = run;
        return;
      }
      run.complete();
    });

    fixture.input.value = '@点子王 出3个方案 -> @X交叉验证 挑刺 -> @总管 合并终稿';
    const sendPromise = fixture.controller.sendMessage();

    await waitFor(() => {
      expect(heldStage1Run).not.toBeNull();
      const strip = within(fixture.state.queueIndicatorEl!);
      expect(strip.getByText(t('chat.queue.relayTag'))).toBeTruthy();
      expect(strip.getByText(/@X交叉验证: 挑刺 → @总管: 合并终稿/)).toBeTruthy();
    });

    heldStage1Run!.complete();
    await sendPromise;

    await waitFor(() => {
      expect(submittedTexts).toHaveLength(3);
    });

    expect(switchCalls).toEqual(['role-ideator', 'role-validator', 'role-manager']);
    expect(submittedTexts[0]).toBe('出3个方案');
    expect(relayContexts[0]).toBeUndefined();

    expect(submittedTexts[1]).toContain('挑刺');
    expect(relayContexts[1]).toContain('出3个方案');
    expect(relayContexts[1]).toContain('Stage 1 output');

    expect(submittedTexts[2]).toContain('合并终稿');
    expect(relayContexts[2]).toContain('Stage 2 output');
    expect(fixture.state.queueIndicatorEl!.classList.contains('claudian-hidden')).toBe(true);
  });

  it('halts remaining pipeline stages and restores them to composer when stopped or when a stage fails', async () => {
    const { fixture, switchCalls } = await createPipelineFixture();
    fixture.native.respond.mockImplementation(run => {
      run.emit({ type: 'turn_started', accepted: true });
      run.emit({ type: 'execution_error', category: 'provider', message: 'Gateway down', recoverable: false });
    });

    fixture.input.value = '@点子王 出文案 -> @X交叉验证 挑刺 -> @总管 合并终稿';
    await fixture.controller.sendMessage();

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(switchCalls).toEqual(['role-ideator']);
    expect(fixture.native.requests).toHaveLength(1);
    expect(fixture.input.value).toBe('@X交叉验证 挑刺 -> @总管 合并终稿');

    const held = fixture.holdNextResponse();
    fixture.input.value = '@点子王 第二次尝试 -> @总管 汇总';
    const pendingSend = fixture.controller.sendMessage();
    await held.started;

    const strip = within(fixture.state.queueIndicatorEl!);
    fireEvent.click(strip.getByRole('button', { name: t('chat.queue.edit') }));
    expect(fixture.input.value).toBe('@总管 汇总');
    expect(fixture.controller.queue.hasPendingPipeline).toBe(false);

    fixture.native.runs.at(-1)!.complete();
    await pendingSend;
  });

  it('delegates a single @role turn, keeps @role in transcript displayContent, and restores primary baseline after settlement', async () => {
    const { fixture, switchCalls, restoredBaselines, getResponderState } = await createPipelineFixture();
    const submittedTexts: string[] = [];

    fixture.native.respond.mockImplementation(run => {
      const request = fixture.native.requests.at(-1)!;
      submittedTexts.push(request.input.filter(part => part.type === 'text').map(part => part.text).join(''));
      run.emit({ type: 'turn_started', accepted: true });
      run.emit({ type: 'text_delta', text: '10 bar names' });
      run.complete();
    });

    fixture.input.value = '让 @点子王 帮我想十个名字';
    fixture.controller.updateDraftRelayPreview();
    await waitFor(() => {
      const strip = within(fixture.state.queueIndicatorEl!);
      expect(strip.getByText(t('chat.workbench.delegateTag'))).toBeTruthy();
      expect(strip.getByText(t('chat.workbench.draftDelegateSummary', { role: '@点子王' }))).toBeTruthy();
    });

    await fixture.controller.sendMessage();

    await waitFor(() => {
      expect(restoredBaselines).toEqual([{ providerId: 'opencode', model: 'kimi-k3.1', roleId: null }]);
    });
    expect(switchCalls).toEqual(['role-ideator']);
    expect(submittedTexts).toEqual(['帮我想十个名字']);
    expect(fixture.state.messages.find(msg => msg.role === 'user')?.displayContent).toBe('让 @点子王 帮我想十个名字');
    expect(getResponderState()).toEqual({ providerId: 'opencode', model: 'kimi-k3.1', roleId: null });
  });

  it('supports natural-prose primary + @role relay chains and skips restoration after manual baseline clear', async () => {
    const { fixture, switchCalls, restoredBaselines, getResponderState } = await createPipelineFixture();
    const submittedTexts: string[] = [];

    fixture.native.respond.mockImplementation(run => {
      const request = fixture.native.requests.at(-1)!;
      submittedTexts.push(request.input.filter(part => part.type === 'text').map(part => part.text).join(''));
      run.emit({ type: 'turn_started', accepted: true });
      run.emit({ type: 'text_delta', text: 'done' });
      if (submittedTexts.length === 1) {
        fixture.controller.clearDelegatedBaseline();
      }
      run.complete();
    });

    fixture.input.value = '先拆解需求，然后让 @点子王 出三版创意 -> @X交叉验证 挑刺';
    await fixture.controller.sendMessage();

    await waitFor(() => {
      expect(submittedTexts).toHaveLength(3);
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(submittedTexts).toEqual([
      '先拆解需求',
      expect.stringContaining('出三版创意'),
      expect.stringContaining('挑刺'),
    ]);
    expect(switchCalls).toEqual(['role-ideator', 'role-validator']);
    expect(restoredBaselines).toEqual([]);
    expect(getResponderState().roleId).toBe('role-validator');
  });

  it('sends plain text without role dispatch when multi-agent mode is disabled or bypassed via [×]', async () => {
    let enabled = false;
    const { fixture, switchCalls } = await createPipelineFixture({
      isMultiAgentModeEnabled: () => enabled,
    });
    const submittedTexts: string[] = [];

    fixture.native.respond.mockImplementation(run => {
      const request = fixture.native.requests.at(-1)!;
      submittedTexts.push(request.input.filter(part => part.type === 'text').map(part => part.text).join(''));
      run.emit({ type: 'turn_started', accepted: true });
      run.emit({ type: 'text_delta', text: 'ok' });
      run.complete();
    });

    fixture.input.value = '@点子王 按原话发给主模型';
    fixture.controller.updateDraftRelayPreview();
    expect(fixture.controller.queue.visible).toBeNull();

    await fixture.controller.sendMessage();
    expect(switchCalls).toEqual([]);
    expect(submittedTexts).toEqual(['@点子王 按原话发给主模型']);

    enabled = true;
    fixture.input.value = '@点子王 @X交叉验证 ';
    fixture.controller.updateDraftRelayPreview();
    const multiPreviewStrip = within(fixture.state.queueIndicatorEl!);
    expect(multiPreviewStrip.getByText(t('chat.queue.relayTag'))).toBeTruthy();
    expect(multiPreviewStrip.getByText(
      t('chat.workbench.draftRelaySummary', { chain: '@点子王 → @X交叉验证' }),
    )).toBeTruthy();

    fixture.input.value = '@点子王 本次跳过点名';
    fixture.controller.updateDraftRelayPreview();
    const strip = within(fixture.state.queueIndicatorEl!);
    fireEvent.click(strip.getByRole('button', { name: t('chat.workbench.bypassRelay') }));
    expect(fixture.state.queueIndicatorEl!.classList.contains('claudian-hidden')).toBe(true);

    await fixture.controller.sendMessage();
    expect(switchCalls).toEqual([]);
    expect(submittedTexts.at(-1)).toBe('@点子王 本次跳过点名');
  });

  it('suppresses stored role instructions and role provenance while multi-agent mode is disabled, restoring them when re-enabled', async () => {
    let enabled = false;
    const { fixture, roles, setStoredRole } = await createPipelineFixture({
      isMultiAgentModeEnabled: () => enabled,
    });
    const ideator = roles.get('role-ideator')!;
    setStoredRole(ideator.id);
    fixture.state.messages = [];

    fixture.native.respond.mockImplementation(run => {
      run.emit({ type: 'turn_started', accepted: true });
      run.emit({ type: 'text_delta', text: 'reply' });
      run.complete();
    });

    await fixture.controller.sendMessage({ content: 'single agent turn' });
    const singleInstructions = fixture.native.requests[0].configuration.systemInstructions;
    expect(singleInstructions).toEqual({
      kind: 'main-agent',
      instructions: expect.not.stringContaining('You are acting in the role **点子王**.'),
    });
    expect(fixture.state.messages.every(msg => msg.responderRoleId === undefined)).toBe(true);

    enabled = true;
    await fixture.controller.sendMessage({ content: 'multi agent turn' });
    const multiInstructions = fixture.native.requests[1].configuration.systemInstructions;
    expect(multiInstructions).toEqual({
      kind: 'main-agent',
      instructions: expect.stringContaining('You are acting in the role **点子王**.'),
    });
    expect(fixture.state.messages.at(-1)?.responderRoleId).toBe(ideator.id);
  });
});
