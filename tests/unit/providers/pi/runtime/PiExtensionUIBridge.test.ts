import { deferred } from '@test/helpers/async';

import { PiExtensionUIBridge, type PiExtensionUIRenderer } from '@/providers/pi/runtime/PiExtensionUIBridge';

function unexpectedDialog(): never {
  throw new Error('Unexpected dialog');
}

function createBridge(
  renderer: Partial<PiExtensionUIRenderer>,
  admitDialog: () => boolean = () => true,
) {
  const transport = { send: vi.fn() };
  const bridge = new PiExtensionUIBridge(
    transport,
    {
      confirm: unexpectedDialog,
      select: unexpectedDialog,
      input: unexpectedDialog,
      editor: unexpectedDialog,
      notify: unexpectedDialog,
      ...renderer,
    },
    undefined,
    admitDialog,
  );
  return { bridge, transport };
}

describe('PiExtensionUIBridge', () => {
  it('sends one response when the session closes as soon as the dialog answers', async () => {
    const renderer = {
      select: vi.fn().mockResolvedValue({ value: 'choice-a' }),
    };
    const { bridge, transport } = createBridge(renderer);

    const answered = deferred();
    transport.send.mockImplementationOnce(() => answered.resolve());
    expect(bridge.handleRequest({ id: 'ui-1', method: 'select', type: 'extension_ui_request' })).toBe(true);
    await answered.promise;
    bridge.cleanup();

    expect(renderer.select).toHaveBeenCalled();
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(transport.send).toHaveBeenCalledWith({
      id: 'ui-1',
      type: 'extension_ui_response',
      value: 'choice-a',
    });
  });

  it('cancels dialog requests when no renderer is available', () => {
    const transport = { send: vi.fn() };
    const bridge = new PiExtensionUIBridge(transport, null);

    bridge.handleRequest({ id: 'ui-1', method: 'confirm', type: 'extension_ui_request' });

    expect(transport.send).toHaveBeenCalledWith({
      cancelled: true,
      id: 'ui-1',
      type: 'extension_ui_response',
    });
  });

  it('cancels a denied dialog before invoking the renderer', () => {
    const renderer = {
      input: vi.fn().mockResolvedValue({ value: 'must-not-be-sent' }),
    };
    const { bridge, transport } = createBridge(renderer, () => false);

    bridge.handleRequest({ id: 'ui-1', method: 'input', type: 'extension_ui_request' });

    expect(renderer.input).not.toHaveBeenCalled();
    expect(transport.send).toHaveBeenCalledWith({
      cancelled: true,
      id: 'ui-1',
      type: 'extension_ui_response',
    });
  });

  it('handles notify without sending a response', () => {
    const renderer = {
      notify: vi.fn(),
    };
    const { bridge, transport } = createBridge(renderer);

    bridge.handleRequest({ message: 'hello', method: 'notify', type: 'extension_ui_request' });

    expect(renderer.notify).toHaveBeenCalledWith({
      message: 'hello',
      method: 'notify',
      type: 'extension_ui_request',
    });
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('cancels pending dialogs on cleanup', () => {
    const renderer = {
      input: vi.fn((_request: unknown, signal: AbortSignal) => new Promise<{ cancelled: true }>((resolve) => {
        signal.addEventListener('abort', () => resolve({ cancelled: true }));
      })),
    };
    const { bridge, transport } = createBridge(renderer);

    bridge.handleRequest({ id: 'ui-1', method: 'input', type: 'extension_ui_request' });
    bridge.cleanup();

    expect(transport.send).toHaveBeenCalledWith({
      cancelled: true,
      id: 'ui-1',
      type: 'extension_ui_response',
    });
  });

  it('does not send duplicate cancellation responses when cleanup aborts a rejecting renderer', async () => {
    const renderer = {
      input: vi.fn((_request: unknown, signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      })),
    };
    const { bridge, transport } = createBridge(renderer);

    bridge.handleRequest({ id: 'ui-1', method: 'input', type: 'extension_ui_request' });
    bridge.cleanup();
    await Promise.resolve();

    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(transport.send).toHaveBeenCalledWith({
      cancelled: true,
      id: 'ui-1',
      type: 'extension_ui_response',
    });
  });
});
