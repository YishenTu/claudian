// @vitest-environment jsdom
import { holdResponse } from '@test/helpers/ConversationPorts';
import { createConversationControllerDeps } from '@test/helpers/features/chat/ConversationControllerFixture';
import { fireEvent, within } from '@testing-library/dom';
import { Modal, Notice } from 'obsidian';
import type { Mock, Mocked } from 'vitest';

import type { ImageAttachment } from '@/core/types';
import { ConversationController } from '@/features/chat/conversation/ConversationController';
import type { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import * as confirmation from '@/shared/modals/ConfirmModal';

const mockNotice = Notice as Mock;
let respondToConfirmation = () => true;
const nativeOpen = Modal.prototype.open;
beforeEach(() => {
  respondToConfirmation = () => true;
  vi.spyOn(confirmation, 'confirm');
  vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
    nativeOpen.call(this);
    const dialog = within(document.body).getByRole('dialog', { name: 'Confirm' });
    const accepted = respondToConfirmation();
    const button = accepted
      ? within(dialog).getAllByRole('button').find(button => button.textContent !== 'Cancel')!
      : within(dialog).getByRole('button', { name: 'Cancel' });
    fireEvent.click(button);
  });
});
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

describe('ConversationRewind', () => {
  let controller: ConversationController;
  let deps: Awaited<ReturnType<typeof createConversationControllerDeps>>;
  let mockCoordinator: Mocked<Pick<ChatExecutionCoordinator, 'previewRewind' | 'rewind'>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockCoordinator = {
      previewRewind: vi.fn().mockResolvedValue({ canRewind: true }),
      rewind: vi.fn().mockResolvedValue({
        canRewind: true, filesChanged: ['a.ts'], sessionStrategy: 'checkpoint-resume', resumeAtMessageId: 'prev-a',
      }),
    };
    deps = (await createConversationControllerDeps({
      getExecutionCoordinator: () => mockCoordinator,
    }));
    controller = new ConversationController(deps);
  });

  it('should find prev/response assistants with bounded scan (skipping non-uuid messages)', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'assistant', content: 'boundary', timestamp: 2 }, // No uuid
      { id: 'm3', role: 'user', content: 'test', timestamp: 3, userMessageId: 'user-uuid' },
      { id: 'm4', role: 'assistant', content: 'boundary2', timestamp: 4 }, // No uuid
      { id: 'm5', role: 'assistant', content: 'resp', timestamp: 5, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m3');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
  });

  it('should initialize a cold conversation execution before previewing rewind', async () => {
    let coordinator: typeof mockCoordinator | null = null;
    const ensureExecutionInitialized = vi.fn().mockImplementation(async () => {
      coordinator = mockCoordinator;
      return true;
    });
    deps = (await createConversationControllerDeps({
      getExecutionCoordinator: () => coordinator,
      ensureExecutionInitialized,
    }));
    controller = new ConversationController(deps);
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2');

    expect(ensureExecutionInitialized).toHaveBeenCalledTimes(1);
    expect(mockCoordinator.previewRewind).toHaveBeenCalledWith(
      'user-uuid',
      'prev-a',
      'code-and-conversation',
    );
    expect(mockCoordinator.rewind).toHaveBeenCalled();
  });

  it('should reject a second rewind while the first preview is pending', async () => {
    const previewResolvers: Array<(value: { canRewind: true }) => void> = [];
    mockCoordinator.previewRewind = vi.fn().mockImplementation(() => (
      new Promise(resolve => { previewResolvers.push(resolve); })
    ));
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    const firstRewind = controller.rewind('m2');
    await Promise.resolve();
    const secondRewind = controller.rewind('m2');
    await Promise.resolve();
    const previewCallCountBeforeResolution = mockCoordinator.previewRewind.mock.calls.length;
    previewResolvers.forEach(resolve => resolve({ canRewind: true }));
    await Promise.all([firstRewind, secondRewind]);

    expect(previewCallCountBeforeResolution).toBe(1);
    expect(mockCoordinator.rewind).toHaveBeenCalledTimes(1);
    expect(mockNotice).toHaveBeenCalledWith(expect.stringContaining('rewind to finish'));
  });

  it('should show Notice when message ID not found', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];

    await controller.rewind('nonexistent');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should show Notice when streaming', async () => {
    holdResponse(deps.session.turns);
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should show Notice when user message has no userMessageId', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2 }, // No userMessageId
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should allow rewind when no previous assistant with uuid exists', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'test', timestamp: 1, userMessageId: 'u1' },
      { id: 'm2', role: 'assistant', content: '', timestamp: 2, assistantMessageId: 'a1' },
    ];

    await controller.rewind('m1');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('u1', undefined, 'code-and-conversation');
  });

  it('should show Notice when no response assistant with uuid exists', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
    ];

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should rewind a prompt whose live response stopped without a native reply id', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'stop me', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, isInterrupt: true },
    ];

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
    expect(deps.getInputEl().value).toBe('stop me');
    expect(deps.renderer.renderMessages).toHaveBeenCalled();
  });

  it('should rewind a prompt recorded with only a replayed interrupt marker', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'stop me', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'user', content: '[Request interrupted by user]', timestamp: 3, isInterrupt: true },
    ];

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
    expect(deps.getInputEl().value).toBe('stop me');
  });

  it('should resume where the provider places the rewound prompt, keeping an earlier stopped turn', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: 'answer', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'stopped earlier', timestamp: 2, userMessageId: 'user-1' },
      { id: 'm3', role: 'assistant', content: 'partial', timestamp: 3, isInterrupt: true },
      { id: 'm4', role: 'user', content: 'later', timestamp: 4, userMessageId: 'user-2' },
      { id: 'm5', role: 'assistant', content: 'reply', timestamp: 5, assistantMessageId: 'resp-a' },
    ];
    // The stopped turn's own interrupt record, which never reached chat with an id.
    mockCoordinator.rewind.mockResolvedValueOnce({
      canRewind: true, filesChanged: [], sessionStrategy: 'checkpoint-resume', resumeAtMessageId: 'marker-1',
    });

    await controller.rewind('m4', 'conversation');

    // `prev-a` precedes the stopped turn, so a provider cutting after the previous reply must not get it.
    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-2', undefined, 'conversation');
    expect(deps.state.messages.map(message => message.id)).toEqual(['m1', 'm2', 'm3']);
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ resumeAtMessageId: 'marker-1' }),
    );
  });

  it('should show i18n Notice on coordinator rewind exception', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    mockCoordinator.rewind.mockRejectedValue(new Error('Coordinator error'));

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    const msg = mockNotice.mock.calls[0][0] as string;
    expect(msg).toContain('Coordinator error');
    expect(deps.state.isRewinding).toBe(false);
  });

  it('should show i18n Notice when canRewind is false', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    mockCoordinator.rewind.mockResolvedValue({ canRewind: false, error: 'No checkpoints' });

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    const msg = mockNotice.mock.calls[0][0] as string;
    expect(msg).toContain('No checkpoints');
  });

  it('should truncateAt, save with resumeAtMessageId, and renderMessages on success', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.usage = { inputTokens: 100, contextTokens: 100, contextWindow: 200000, percentage: 0.05 };
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    const truncateSpy = vi.spyOn(deps.state, 'truncateAt');

    await controller.rewind('m2');

    expect(confirmation.confirm).toHaveBeenCalledWith(
      deps.plugin.app,
      expect.stringContaining('cannot be undone'),
      'Rewind',
    );
    expect(vi.mocked(confirmation.confirm).mock.calls[0][1]).not.toContain('does not affect');
    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
    expect(truncateSpy).toHaveBeenCalledWith('m2');
    expect(deps.state.usage).toBeNull();
    expect(deps.renderer.renderMessages).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Function)
    );
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ resumeAtMessageId: 'prev-a' })
    );

    // Should populate input with rewound message content
    const inputEl = deps.getInputEl();
    expect(inputEl.value).toBe('test');
    expect(inputEl.focus).toHaveBeenCalled();

    // Should show success notice with file count
    const noticeMsg = mockNotice.mock.calls[0][0] as string;
    expect(noticeMsg).toContain('1');

    truncateSpy.mockRestore();
  });

  it('should restore the rewound message through the composer owner', async () => {
    deps = (await createConversationControllerDeps({
      getExecutionCoordinator: () => mockCoordinator,
    }));
    controller = new ConversationController(deps);
    const images: ImageAttachment[] = [{ id: 'image-1', name: 'reference.png', mediaType: 'image/png', data: 'aA==', size: 1, source: 'file' }];
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      {
        content: '',
        displayContent: 'restore this prompt',
        id: 'm2',
        images: images,
        role: 'user',
        timestamp: 2,
        userMessageId: 'user-uuid',
      },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2');

    expect(deps.getInputEl().value).toBe('restore this prompt');
    expect(deps.getInputEl().focus).toHaveBeenCalled();
  });

  it('should rewind to before the first user message and clear provider session state', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'first prompt', timestamp: 1, userMessageId: 'user-uuid' },
      { id: 'm2', role: 'assistant', content: 'resp', timestamp: 2, assistantMessageId: 'resp-a' },
    ];

    mockCoordinator.rewind.mockResolvedValueOnce({
      canRewind: true, filesChanged: [], sessionStrategy: 'checkpoint-resume', resumeAtMessageId: null,
    });

    await controller.rewind('m1');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', undefined, 'code-and-conversation');
    expect(deps.state.messages).toEqual([]);
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        messages: [],
        sessionId: null,
        providerState: undefined,
        resumeAtMessageId: undefined,
      })
    );
    expect(deps.getInputEl().value).toBe('first prompt');
  });

  it('should pass conversation-only mode and keep file changes', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2', 'conversation');

    expect(confirmation.confirm).toHaveBeenCalledWith(
      deps.plugin.app,
      'Rewind conversation to this point? File changes will be kept.',
      'Rewind',
    );
    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'conversation');
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ resumeAtMessageId: 'prev-a' })
    );
    const noticeMsg = mockNotice.mock.calls[0][0] as string;
    expect(noticeMsg).toBe('Rewound conversation; file changes kept');
  });

  it('should preview file rewind and surface provider conflicts before confirmation', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];
    mockCoordinator.previewRewind = vi.fn().mockResolvedValue({
      canRewind: true,
      conflicts: [{ conflictType: 'modified_externally', path: 'notes/conflicted.md' }],
      filesChanged: ['notes/conflicted.md'],
    });

    await controller.rewind('m2');

    expect(mockCoordinator.previewRewind).toHaveBeenCalledWith(
      'user-uuid',
      'prev-a',
      'code-and-conversation',
    );
    expect(confirmation.confirm).toHaveBeenCalledWith(
      deps.plugin.app,
      expect.stringContaining('notes/conflicted.md'),
      'Rewind',
    );
    expect(vi.mocked(confirmation.confirm).mock.calls[0][1]).toContain('overwritten');
    expect(mockCoordinator.rewind).toHaveBeenCalled();
  });

  it('should abort when provider rewind preview rejects the checkpoint', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];
    mockCoordinator.previewRewind = vi.fn().mockResolvedValue({
      canRewind: false,
      error: 'Checkpoint is no longer available',
    });

    await controller.rewind('m2');

    expect(confirmation.confirm).not.toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(mockNotice).toHaveBeenCalledWith(expect.stringContaining('Checkpoint is no longer available'));
  });

  it('should leave provider-native session persistence to the coordinator', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'first prompt', timestamp: 1, userMessageId: 'user-uuid' },
      { id: 'm2', role: 'assistant', content: 'resp', timestamp: 2, assistantMessageId: 'resp-a' },
    ];
    mockCoordinator.rewind.mockResolvedValue({
      canRewind: true,
      filesChanged: [],
      sessionStrategy: 'preserve-provider-session',
    });

    await controller.rewind('m1');

    const updates = (deps.plugin.updateConversation as Mock).mock.calls[0][1];
    expect(updates).toEqual(expect.objectContaining({
      messages: [],
      resumeAtMessageId: undefined,
    }));
    expect(updates).not.toHaveProperty('sessionId');
    expect(updates).not.toHaveProperty('providerState');
  });

  it('should abort when confirmation is declined', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    respondToConfirmation = () => false;

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(mockNotice).not.toHaveBeenCalled();
  });

  it('should re-check streaming state after confirmation dialog', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    respondToConfirmation = () => {
      // Rewind closes turn admission, so only an outside owner change can make the tab busy here.
      vi.spyOn(deps.session, 'hasActiveTurn', 'get').mockReturnValue(true);
      return true;
    };

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(mockNotice).toHaveBeenCalled();
  });

  it('should show a warning notice when rewind succeeded but save failed', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    (deps.plugin.updateConversation as Mock).mockRejectedValueOnce(new Error('Save failed'));

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
    const msg = mockNotice.mock.calls[0][0] as string;
    expect(msg).toContain('Save failed');
  });
});
