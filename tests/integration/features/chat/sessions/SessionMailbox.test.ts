import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deferred } from '@test/helpers/async';
import { createSessionModelStub } from '@test/helpers/ConversationPorts';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { MailboxFile } from '@/core/messaging/MailboxFile';
import type { MailboxMessage } from '@/core/messaging/sessionMessageEnvelope';
import type { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { InputController } from '@/features/chat/input/InputController';
import { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { SessionMailbox } from '@/features/chat/sessions/SessionMailbox';

const createVault = () => {
  const vaultPath = mkdtempSync(join(tmpdir(), 'claudian-mailbox-'));
  onTestFinished(() => rmSync(vaultPath, { recursive: true, force: true }));
  return vaultPath;
};
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const message = (text: string): MailboxMessage => ({ sender: { kind: 'session', session: { from: 'Sender', sessionId: 'sender' } }, text });
const signal = new AbortController().signal;

function setup(vaultPath = createVault()) {
  let available = true;
  let userQueued = false;
  let holdHandoff = false;
  const hydrate = deferred<void>();
  const sent: string[] = [];
  const completions: Array<ReturnType<typeof deferred<void>>> = [];
  const callbacks: Array<Parameters<InputController['sendSessionMessage']>[1]> = [];
  const stops = vi.fn();
  const coordinator = { hasBackgroundWork: false, cancel: vi.fn(), dispose: async () => undefined } as unknown as ChatExecutionCoordinator;
  const runtime = new ChatSessionRuntime({ conversationId: 'target', providerId: 'claude', draftModel: null }, coordinator, session => {
    const model = createSessionModelStub(session);
    model.hydrate = () => hydrate.promise;
    Object.assign(model.inputController, {
      interruptForSessionMessage: stops,
      sendSessionMessage: (entry: MailboxMessage, options: typeof callbacks[number]) => runtime.turns.run(async () => {
        callbacks.push(options);
        const done = deferred<void>();
        completions.push(done);
        if (!holdHandoff) {
          options.assertBeforeHandoff();
          sent.push(entry.text);
        }
        await done.promise;
      }),
    });
    Object.defineProperty(model.inputController, 'canStartSessionMessage', { get: () => !userQueued && !runtime.turns.isActive });
    return model;
  });
  const discarded = vi.fn();
  const mailbox = new SessionMailbox({ runtime, storage: new MailboxFile(vaultPath, getInstallationKey()), isTargetAvailable: () => available, onDiscard: entries => discarded(entries.map(entry => entry.message)) });
  runtime.installMailbox(mailbox);
  const send = (text: string, mode?: 'interrupt') => mailbox.deliver({ message: message(text), mode, signal });
  return { vaultPath, runtime, mailbox, send, stops, hydrate, sent, completions, callbacks, discarded,
    setHoldHandoff: (value: boolean) => { holdHandoff = value; },
    setAvailable: (value: boolean) => { available = value; },
    setUserQueued: (value: boolean) => { userQueued = value; runtime.notifyChanged(); },
  };
}

describe('session mailbox lifetime and dispatch', () => {
  it('hydrates headlessly once and delivers FIFO with user work taking precedence', async () => {
    const h = setup();
    expect(await h.send('first')).toBe('started');
    expect(await h.send('second')).toBe('queued');
    expect(h.runtime.isIdle).toBe(false);
    expect(h.runtime.isWorking).toBe(false);
    h.setUserQueued(true);
    h.hydrate.resolve();
    await flush();
    expect(h.sent).toEqual([]);
    h.setUserQueued(false);
    await flush();
    expect(h.sent).toEqual(['first']);
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['first', 'second']);
    h.completions[1].resolve();
    await flush();
    expect(h.runtime.isIdle).toBe(true);
    await h.runtime.dispose();
  });

  it.each(['stop', 'archived'] as const)('fences pending hydration after %s', async action => {
    const h = setup();
    void h.send('pending');
    if (action === 'stop') h.runtime.cancelTurn('user');
    else { h.setAvailable(false); h.runtime.notifyChanged(); }
    h.hydrate.resolve();
    await flush();
    expect(h.sent).toEqual([]);
    expect(h.mailbox.hasPending).toBe(false);
    expect(h.discarded).toHaveBeenCalledWith([message('pending')]);
    await h.runtime.dispose();
  });

  it.each([
    ['stops hydrating', 'hydrating', ['urgent', 'first', 'second']],
    ['has prepared the first message', 'preparing', ['urgent', 'first', 'second']],
    ['has handed the first message over', 'sending', ['urgent', 'second']],
    ['hears the handed over message was never sent', 'returned', ['urgent', 'first', 'second']],
  ] as const)('keeps waiting messages in order for the next launch when shutdown %s', async (_case, phase, expected) => {
    const h = setup();
    h.setHoldHandoff(phase === 'preparing');
    void h.send('first');
    if (phase !== 'hydrating') {
      h.hydrate.resolve();
      await flush();
    }
    void h.send('second');
    // Interrupts go ahead of everything not already being sent.
    await h.send('urgent', 'interrupt');
    h.runtime.beginShutdown();
    if (phase === 'hydrating') h.hydrate.resolve();
    else {
      if (phase !== 'sending') h.callbacks[0].onUnsent('discarded');
      h.completions[0].resolve();
    }
    await flush();
    await h.runtime.dispose();
    expect(h.sent).toEqual(phase === 'hydrating' || phase === 'preparing' ? [] : ['first']);
    expect(h.discarded).not.toHaveBeenCalled();

    const next = setup(h.vaultPath);
    next.hydrate.resolve();
    next.mailbox.wake();
    for (const index of expected.keys()) {
      await flush();
      next.completions[index].resolve();
    }
    await flush();
    expect(next.sent).toEqual(expected);
    await next.runtime.dispose();
    expect(setup(h.vaultPath).mailbox.hasPending).toBe(false);
  });

  it('discards terminal hydration failure instead of retrying it', async () => {
    const h = setup();
    void h.send('failed');
    h.hydrate.reject(new Error('Provider initialization failed'));
    await flush();
    expect(h.discarded).toHaveBeenCalledWith([message('failed')]);
    expect(h.sent).toEqual([]);
    expect(h.mailbox.hasPending).toBe(false);
    expect(h.runtime.isIdle).toBe(true);
    await h.runtime.dispose();
  });

  it('discards a terminal unsent turn and advances to the next entry once', async () => {
    const h = setup();
    h.hydrate.resolve();
    void h.send('failed');
    void h.send('next');
    await flush();
    h.callbacks[0].onUnsent('discarded');
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['failed', 'next']);
    expect(h.discarded).toHaveBeenCalledWith([message('failed')]);
    h.completions[1].resolve();
    await flush();
    await h.runtime.dispose();
  });

  it('rechecks eligibility when competing work settles before a deferred attempt unwinds', async () => {
    const h = setup();
    h.hydrate.resolve();
    void h.send('first');
    await flush();
    h.setUserQueued(true);
    h.callbacks[0].onUnsent('deferred');
    h.setUserQueued(false);
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['first', 'first']);
    expect(h.discarded).not.toHaveBeenCalled();
    h.completions[1].resolve();
    await flush();
    expect(h.mailbox.hasPending).toBe(false);
    await h.runtime.dispose();
  });

  it('does not resurrect a deferred return after Stop clears its generation', async () => {
    const h = setup();
    h.hydrate.resolve();
    void h.send('first');
    await flush();
    void h.send('second');
    h.runtime.cancelTurn('user');
    h.callbacks[0].onUnsent('deferred');
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['first']);
    expect(h.mailbox.hasPending).toBe(false);
    await h.runtime.dispose();
  });

  it('delivers an interrupt first when an older dispatch is still hydrating', async () => {
    const h = setup();
    expect(await h.send('older')).toBe('started');
    const sentAtStop: string[][] = [];
    h.stops.mockImplementation(() => { sentAtStop.push([...h.sent]); });
    // No turn is running yet, so the interrupt has nothing to stop; it is simply first.
    expect(await h.send('interrupt', 'interrupt')).toBe('queued');
    h.hydrate.resolve();
    await flush();
    expect(sentAtStop).toEqual([[]]);
    expect(h.sent).toEqual(['interrupt']);
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['interrupt', 'older']);
    h.completions[1].resolve();
    await flush();
    await h.runtime.dispose();
  });

  it('returns a deferred older entry behind an interrupt admitted meanwhile', async () => {
    const h = setup();
    h.hydrate.resolve();
    void h.send('older');
    await flush();
    expect(await h.send('interrupt', 'interrupt')).toBe('interrupted');
    expect(h.stops).toHaveBeenCalledTimes(1);
    h.callbacks[0].onUnsent('deferred');
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['older', 'interrupt']);
    h.completions[1].resolve();
    await flush();
    expect(h.sent).toEqual(['older', 'interrupt', 'older']);
    h.completions[2].resolve();
    await flush();
    await h.runtime.dispose();
  });

  it('keeps a deferred newer interrupt ahead of older ones, behind interrupts admitted during its attempt', async () => {
    const h = setup();
    h.hydrate.resolve();
    void h.send('running');
    await flush();
    for (const text of ['old interrupt', 'new interrupt']) await h.send(text, 'interrupt');
    h.completions[0].resolve();
    await flush();
    expect(h.sent).toEqual(['running', 'new interrupt']);
    await h.send('newest interrupt', 'interrupt');
    h.callbacks[1].onUnsent('deferred');
    h.completions[1].resolve();
    await flush();
    for (const index of [2, 3, 4]) {
      h.completions[index].resolve();
      await flush();
    }
    expect(h.sent).toEqual(['running', 'new interrupt', 'newest interrupt', 'new interrupt', 'old interrupt']);
    await h.runtime.dispose();
  });
});
