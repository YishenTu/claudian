/** @vitest-environment jsdom */
import '@/providers';

import type { FakeRun } from '@test/helpers/ChatExecutionHarness';
import { createFixture } from '@test/helpers/ChatInputHarness';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createRolesFake, roleRecord } from '@test/helpers/features/chat/RolesFake';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import type { ProviderId } from '@/core/providers/types';
import { t } from '@/i18n/i18n';

afterEach(() => {
  vi.restoreAllMocks();
});

async function createPipelineFixture() {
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

  let currentProviderId: ProviderId = 'claude';
  const baseTime = testDate().getTime();
  let conversation = conversationRecord('conversation-1', {
    title: 'Pipeline session',
    providerId: 'claude',
    selectedModel: 'claude-sonnet-4-5',
    segments: [],
  });

  const switchCalls: string[] = [];
  const fixture = await createFixture({
    getTabProviderId: () => currentProviderId,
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

  return { fixture, conversation, switchCalls, roles };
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
});
