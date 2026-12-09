import { findRoleMentionTokens, resolveRoleDispatchPlan } from '@/core/prompt/rolePrompt';
import type { RoleRecord } from '@/core/types';

function role(id: string, name: string, archived = false): RoleRecord {
  return {
    id,
    name,
    description: '',
    instructions: `Follow ${name}.`,
    providerId: 'claude',
    model: 'claude-sonnet-4-5',
    order: 0,
    isArchived: archived,
    createdAt: 1,
    updatedAt: 1,
  };
}

const roles = [
  role('r-idea', '点子王'),
  role('r-idea-pro', '点子王Pro'),
  role('r-check', 'X交叉验证'),
  role('r-code', '编程'),
  role('r-old', '旧角色', true),
];

describe('findRoleMentionTokens', () => {
  it('matches completed @role tokens with CJK/arrow prefixes, longest name first, and ignores emails/paths/code', () => {
    const tokens = findRoleMentionTokens(
      '先让@点子王Pro 出初稿，再让@点子王。挑亮点，->@X交叉验证 审核',
      roles,
    );
    expect(tokens.map(token => [token.role.id, token.fullMatch])).toEqual([
      ['r-idea-pro', '@点子王Pro'],
      ['r-idea', '@点子王'],
      ['r-check', '@X交叉验证'],
    ]);

    expect(findRoleMentionTokens('mail@点子王 notes/@编程.md `@点子王`\n```\n@点子王 忽略\n```', roles)).toEqual([]);
    expect(findRoleMentionTokens('@旧角色 忽略', roles)).toEqual([]);
  });

  it('respects allowEndOfInput vs existing-chip persistence at end of draft', () => {
    expect(findRoleMentionTokens('@点子王', roles)).toEqual([]);
    expect(findRoleMentionTokens('@点子王', roles, { allowEndOfInput: true })).toHaveLength(1);
    expect(findRoleMentionTokens('@点子王', roles, { isExistingChip: (index, length) => index === 0 && length === 4 })).toHaveLength(1);
  });
});

describe('resolveRoleDispatchPlan', () => {
  it('resolves single leading or lead-in @role delegations while preserving context prefixes', () => {
    expect(resolveRoleDispatchPlan('@点子王 帮我想十个名字', roles)).toEqual({
      mode: 'delegate',
      stages: [{
        role: roles[0],
        prompt: '帮我想十个名字',
        rawStageText: '@点子王 帮我想十个名字',
      }],
    });

    expect(resolveRoleDispatchPlan('让 @点子王：给 3 个方案', roles)).toEqual({
      mode: 'delegate',
      stages: [{
        role: roles[0],
        prompt: '给 3 个方案',
        rawStageText: '让 @点子王：给 3 个方案',
      }],
    });

    expect(resolveRoleDispatchPlan('关于新酒单，@点子王 给 5 个方向', roles)).toEqual({
      mode: 'delegate',
      stages: [{
        role: roles[0],
        prompt: '关于新酒单，给 5 个方向',
        rawStageText: '关于新酒单，@点子王 给 5 个方向',
      }],
    });
  });

  it('parses primary prefix + natural prose multi-role chains and coordinate conjunctions', () => {
    const prosePlan = resolveRoleDispatchPlan(
      '先分析需求痛点，然后让 @点子王 出三个创意，最后交给 @X交叉验证 挑刺',
      roles,
    );
    expect(prosePlan?.mode).toBe('pipeline');
    expect(prosePlan?.stages.map(stage => ({
      roleId: stage.role?.id ?? null,
      prompt: stage.prompt,
    }))).toEqual([
      { roleId: null, prompt: '先分析需求痛点' },
      { roleId: 'r-idea', prompt: '出三个创意' },
      { roleId: 'r-check', prompt: '挑刺' },
    ]);

    const sharedTask = resolveRoleDispatchPlan('让 @点子王 和 @X交叉验证 一起评审定价', roles);
    expect(sharedTask?.mode).toBe('pipeline');
    expect(sharedTask?.stages.map(stage => [stage.role?.id, stage.prompt])).toEqual([
      ['r-idea', '一起评审定价'],
      ['r-check', '一起评审定价'],
    ]);

    const spaceAdjacent = resolveRoleDispatchPlan('@点子王 @X交叉验证 推导并验算', roles);
    expect(spaceAdjacent?.mode).toBe('pipeline');
    expect(spaceAdjacent?.stages.map(stage => [stage.role?.id, stage.prompt])).toEqual([
      ['r-idea', '推导并验算'],
      ['r-check', '推导并验算'],
    ]);
  });

  it('supports arrow fallback prompts, collapses adjacent duplicate roles, and ignores bare mentions', () => {
    const arrowPlan = resolveRoleDispatchPlan('@点子王 出方案 -> @X交叉验证', roles, {
      fallbackStagePrompt: target => `Review ${target.name}`,
    });
    expect(arrowPlan?.stages.map(stage => [stage.role?.id, stage.prompt])).toEqual([
      ['r-idea', '出方案'],
      ['r-check', 'Review X交叉验证'],
    ]);

    const collapsed = resolveRoleDispatchPlan('@点子王 思路一 -> @点子王 思路二', roles);
    expect(collapsed).toEqual({
      mode: 'delegate',
      stages: [{
        role: roles[0],
        prompt: '思路一\n思路二',
        rawStageText: '@点子王 思路一\n@点子王 思路二',
      }],
    });

    expect(resolveRoleDispatchPlan('@点子王', roles)).toBeNull();
    expect(resolveRoleDispatchPlan('普通消息没有角色', roles)).toBeNull();
  });
});
