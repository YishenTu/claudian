/** @vitest-environment jsdom */

import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { TEST_CODEX_CATALOG } from '@test/helpers/codexModels';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createRolesFake, roleRecord } from '@test/helpers/features/chat/RolesFake';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { App } from 'obsidian';

import type { RoleCreateInput } from '@/core/types';
import { formatComposerSessionMention } from '@/features/chat/composer/composerSessionMentions';
import { UnifiedLauncherModal } from '@/features/chat/ui/UnifiedLauncherModal';
import { t } from '@/i18n/i18n';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function setupModal(options: {
  conversationId?: string | null;
  conversationTitle?: string;
  providerId?: string;
  model?: string;
  reasoning?: string | null;
  permissionMode?: string;
  roleId?: string | null;
  modelNotes?: Record<string, string>;
  pinnedModels?: string[];
  extraOpencodeModels?: Array<{ rawId: string; label: string; description?: string }>;
} = {}) {
  const app = new App();
  const roles = createRolesFake([
    roleRecord({
      id: 'role-architect',
      name: 'Backend Architect',
      description: 'Designs reliable concurrent services',
      instructions: 'Verify invariants and boundaries first.',
      providerId: 'codex',
      model: 'openai-codex/gpt-5.5',
      reasoning: 'high',
      permissionMode: 'manual',
      icon: 'server',
      color: 'blue',
    }),
  ]);
  const createdRoles: Array<{ id: string; input: RoleCreateInput }> = [];
  vi.spyOn(roles, 'create').mockImplementation(async (input) => {
    const id = `created-role-${createdRoles.length + 1}`;
    const record = roleRecord({
      id,
      name: input.name,
      description: input.description ?? '',
      instructions: input.instructions,
      providerId: input.providerId,
      model: input.model,
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.icon ? { icon: input.icon } : {}),
      ...(input.color ? { color: input.color } : {}),
    });
    createdRoles.push({ id, input });
    roles.put(record);
    return record;
  });

  const host = await createChatFeatureHost({
    app,
    roles,
    settings: {
      model: 'fable',
      effortLevel: 'medium',
      permissionMode: 'manual',
      modelNotes: options.modelNotes ?? {
        'claude:fable': 'relay -> Kimi k3.1-pro[1M]',
      },
      pinnedModels: options.pinnedModels ?? [],
      providerConfigs: {
        claude: {
          enabled: true,
          ...claudeCatalogFixture(['fable', 'sonnet', 'opus'], ['low', 'medium', 'high']),
        },
        codex: {
          enabled: true,
          discoveredModels: TEST_CODEX_CATALOG,
          visibleModels: ['gpt-5.4-mini', 'gpt-5.5'],
        },
        ...(options.extraOpencodeModels ? {
          opencode: {
            enabled: true,
            visibleModels: options.extraOpencodeModels.map(item => item.rawId),
            discoveredModels: options.extraOpencodeModels,
          },
        } : {}),
      },
    },
  });

  const applyToCurrent = vi.fn(async () => true);
  const startNewChat = vi.fn(async () => undefined);
  const handOffChat = vi.fn(async () => undefined);

  const modal = new UnifiedLauncherModal(app, {
    host,
    activeSession: {
      conversationId: options.conversationId ?? null,
      conversationTitle: options.conversationTitle ?? 'Relay debug session',
      providerId: options.providerId ?? 'claude',
      model: options.model ?? 'fable',
      reasoning: options.reasoning === undefined ? 'medium' : options.reasoning,
      permissionMode: options.permissionMode ?? 'manual',
      serviceTier: 'default',
      roleId: options.roleId ?? null,
      isStreaming: false,
      isSideChat: false,
    },
    applyToCurrent,
    startNewChat,
    handOffChat,
  });
  modal.open();
  const dialog = screen.getByRole('dialog', { name: t('chat.unifiedPicker.title') });
  return { dialog, modal, host, roles, applyToCurrent, startNewChat, handOffChat, createdRoles };
}

describe('UnifiedLauncherModal', () => {
  it('filters across roles, CLI models, and route notes with zero accessibility violations', async () => {
    const { dialog } = await setupModal();
    const scope = within(dialog);

    expect(scope.getByRole('button', { name: /^Backend Architect\b/ })).toBeTruthy();
    expect(scope.getByRole('option', { name: /fable/ })).toBeTruthy();
    expect(scope.getByRole('option', { name: /GPT-5\.5/ })).toBeTruthy();
    expect(await axe(dialog)).toHaveNoViolations();

    const search = scope.getByRole('searchbox', { name: t('chat.unifiedPicker.searchPlaceholder') });
    fireEvent.input(search, { target: { value: 'Kimi k3.1' } });
    expect(scope.getByRole('option', { name: /fable/ })).toBeTruthy();
    expect(scope.queryByRole('option', { name: /GPT-5\.5/ })).toBeNull();
    expect(scope.queryByRole('button', { name: /^Backend Architect\b/ })).toBeNull();

    fireEvent.input(search, { target: { value: 'concurrent' } });
    expect(scope.getByRole('button', { name: /^Backend Architect\b/ })).toBeTruthy();
    expect(scope.queryByRole('option', { name: /fable/ })).toBeNull();
  });

  it('keeps Thinking and Permission controls interactive on non-current providers, saves route notes inline, and applies blank draft selections explicitly', async () => {
    const { dialog, host, applyToCurrent } = await setupModal({ conversationId: null, providerId: 'claude' });
    const scope = within(dialog);

    // Select a Codex model while the blank draft currently sits on Claude.
    fireEvent.click(scope.getByRole('option', { name: /GPT-5\.5/ }));

    // Inspector remains fully interactive (no inert lock) for the inspected provider.
    expect(dialog.querySelector('[inert]')).toBeNull();
    const highEffortBtn = scope.getByRole('button', { name: 'High' });
    fireEvent.click(highEffortBtn);
    expect(scope.getByRole('button', { name: 'High' }).getAttribute('aria-pressed')).toBe('true');

    const routeInput = scope.getByRole('textbox', { name: t('chat.unifiedPicker.routeNoteLabel') }) as HTMLInputElement;
    fireEvent.change(routeInput, { target: { value: 'direct -> gpt-5.5' } });
    await waitFor(() => {
      expect(host.settings.modelNotes['codex:openai-codex/gpt-5.5']).toBe('direct -> gpt-5.5');
    });
    expect(scope.getAllByText('direct -> gpt-5.5')).toHaveLength(2);

    fireEvent.click(scope.getByRole('button', { name: t('chat.unifiedPicker.actions.applyCurrent') }));
    await waitFor(() => {
      expect(applyToCurrent).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'codex',
        model: 'openai-codex/gpt-5.5',
        reasoning: 'high',
        roleId: null,
      }));
    });
  });

  it('defaults cross-CLI selection on a bound conversation to Apply in-place while keeping Start New and Handoff available', async () => {
    const { dialog, applyToCurrent, startNewChat, handOffChat } = await setupModal({
      conversationId: 'conv-bound-1',
      conversationTitle: 'Schema refactor',
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
    });
    const scope = within(dialog);

    // Selecting Backend Architect switches inspected provider to Codex on a bound Claude session.
    fireEvent.click(scope.getByRole('button', { name: /^Backend Architect\b/ }));
    const applyBtn = scope.getByRole('button', { name: t('chat.unifiedPicker.actions.applyCurrent') });
    const startNewBtn = scope.getByRole('button', { name: t('chat.unifiedPicker.actions.startNew') });
    const handoffBtn = scope.getByRole('button', { name: t('chat.unifiedPicker.actions.handoff') });
    expect(applyBtn.classList.contains('mod-cta')).toBe(true);
    expect(startNewBtn.classList.contains('mod-cta')).toBe(false);
    expect(handoffBtn.classList.contains('mod-cta')).toBe(false);
    expect(await axe(dialog)).toHaveNoViolations();

    fireEvent.click(applyBtn);
    await waitFor(() => {
      expect(applyToCurrent).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'codex',
        model: 'openai-codex/gpt-5.5',
        roleId: 'role-architect',
      }));
    });
    expect(startNewChat).not.toHaveBeenCalled();
    expect(handOffChat).not.toHaveBeenCalled();
  });

  it('still launches @session Context Handoff in a new tab when explicitly chosen on a bound conversation', async () => {
    const { dialog, startNewChat, handOffChat } = await setupModal({
      conversationId: 'conv-bound-2',
      conversationTitle: 'Schema refactor',
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
    });
    const scope = within(dialog);

    fireEvent.click(scope.getByRole('button', { name: /^Backend Architect\b/ }));
    fireEvent.click(scope.getByRole('button', { name: t('chat.unifiedPicker.actions.handoff') }));
    await waitFor(() => {
      expect(handOffChat).toHaveBeenCalledTimes(1);
    });
    const passedSeed = (handOffChat.mock.calls[0] as unknown as [{ providerId: string; model: string; roleId: string; draftText: string }])[0];
    expect(passedSeed).toMatchObject({
      providerId: 'codex',
      model: 'openai-codex/gpt-5.5',
      roleId: 'role-architect',
    });
    expect(passedSeed.draftText).toContain(formatComposerSessionMention('Schema refactor', 'conv-bound-2'));
    expect(startNewChat).not.toHaveBeenCalled();
  });

  it('imports starter role presets once without duplicating existing role names', async () => {
    const { dialog, roles, createdRoles } = await setupModal();
    const scope = within(dialog);

    const importBtn = scope.getByRole('button', { name: t('chat.roles.importPresets') });
    fireEvent.click(importBtn);
    await waitFor(() => {
      expect(createdRoles.length).toBeGreaterThanOrEqual(5);
    });
    const countAfterFirstImport = roles.list().length;
    expect(createdRoles.map(entry => entry.input.name)).toContain(t('chat.roles.presets.ideator.name'));

    fireEvent.click(importBtn);
    await waitFor(() => {
      expect(roles.list().length).toBe(countAfterFirstImport);
    });
  });

  it('hides redundant Role attachment dropdown when inspecting a role, shows Active badge, and applies on double-click', async () => {
    const { dialog, applyToCurrent } = await setupModal({
      conversationId: 'conv-active-role',
      providerId: 'codex',
      model: 'openai-codex/gpt-5.5',
      roleId: 'role-architect',
    });
    const scope = within(dialog);

    const roleBtn = scope.getByRole('button', { name: /^Backend Architect\b/ });
    expect(within(roleBtn).getByText(t('chat.unifiedPicker.activeBadge'))).toBeTruthy();
    expect(scope.queryByLabelText(t('chat.unifiedPicker.roleAssignLabel'))).toBeNull();

    // Selecting a model reveals the optional Role attachment selector again.
    fireEvent.click(scope.getByRole('option', { name: /fable/ }));
    expect(scope.getByLabelText(t('chat.unifiedPicker.roleAssignLabel'))).toBeTruthy();

    fireEvent.dblClick(roleBtn);
    await waitFor(() => {
      expect(applyToCurrent).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'codex',
        model: 'openai-codex/gpt-5.5',
        roleId: 'role-architect',
      }));
    });
  });

  it('pins favorite models via star controls and folds multi-prefix OpenCode sub-groups with auto-expand on search', async () => {
    const opencodeModels = [
      { rawId: 'volc/glm-5.4', label: '火山 Agent Plan/GLM-5.4' },
      { rawId: 'volc/kimi-k2.8', label: '火山 Agent Plan/Kimi-K2.8' },
      { rawId: 'volc/glm-5.3', label: '火山 Agent Plan/GLM-5.3' },
      { rawId: 'qwen/qwen4-max', label: '千问AI平台/Qwen4-Max' },
      { rawId: 'qwen/qwen3.8-max', label: '千问AI平台/Qwen3.8-Max' },
      { rawId: 'qwen/qwen3.8-flash', label: '千问AI平台/Qwen3.8-Flash' },
      { rawId: 'kimi/k3.1-pro', label: 'Kimi For Coding/Kimi K3.1 Pro (1M)' },
      { rawId: 'kimi/k3.1-fast', label: 'Kimi For Coding/Kimi K3.1 Fast' },
      { rawId: 'kimi/k3.0', label: 'Kimi For Coding/Kimi K3.0' },
    ];
    const { dialog, host } = await setupModal({ extraOpencodeModels: opencodeModels });
    const scope = within(dialog);

    // First sub-group expands by default (> 8 models), later collapsed groups open on toggle or search.
    const kimiToggle = scope.getByRole('button', { name: /Kimi For Coding/ });
    expect(kimiToggle.getAttribute('aria-expanded')).toBe('false');
    expect(scope.queryByRole('option', { name: /Kimi K3\.1 Pro/ })).toBeNull();

    fireEvent.click(kimiToggle);
    const kimiOption = scope.getByRole('option', { name: /Kimi K3\.1 Pro/ });
    expect(kimiOption).toBeTruthy();

    // Star/pin via the row star control and verify Favorites section renders cleanly.
    const starEl = kimiOption.querySelector('[data-pin-toggle="true"]')!;
    fireEvent.click(starEl);
    await waitFor(() => {
      expect(host.settings.pinnedModels).toContain('opencode:opencode:kimi/k3.1-pro');
    });
    const favoritesListbox = scope.getByRole('listbox', { name: t('chat.unifiedPicker.sections.favorites') });
    expect(within(favoritesListbox).getByRole('option', { name: /Kimi K3\.1 Pro/ })).toBeTruthy();
    expect(await axe(dialog)).toHaveNoViolations();

    // Searching auto-expands collapsed groups matching the query.
    const search = scope.getByRole('searchbox', { name: t('chat.unifiedPicker.searchPlaceholder') });
    fireEvent.input(search, { target: { value: 'Qwen4-Max' } });
    expect(scope.getByRole('option', { name: /Qwen4-Max/ })).toBeTruthy();
  });
});
