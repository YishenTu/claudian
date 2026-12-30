/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { holdAnimationFrames } from '@test/helpers/dom/animationFrames';
import { approvalDecisionOptions } from '@test/helpers/features/chat/approvalDecisionOptions';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import { type InlineAskQuestionConfig, InlineAskUserQuestion } from '@/features/chat/interactions/InlineAskUserQuestion';
import { SessionInteractions } from '@/features/chat/interactions/SessionInteractions';
import { NavigationController } from '@/features/chat/navigation/NavigationController';
import { setLocale, t } from '@/i18n/i18n';

beforeEach(() => document.body.replaceChildren());

function mountPopoutApproval(timeout?: InlineAskQuestionConfig['timeout']) {
  const frame = document.body.appendChild(document.createElement('iframe'));
  const popout = frame.contentWindow!;
  const mainFrames = holdAnimationFrames();
  const popoutFrames = holdAnimationFrames(popout);
  const parent = popout.document.body.appendChild(document.createElement('div'));
  const resolve = vi.fn();
  const panel = new InlineAskUserQuestion(parent, {
    questions: [{ question: 'Allow this command?', options: [{ label: 'Allow once' }, { label: 'Deny' }] }],
  }, resolve, undefined, { immediateSelect: true, showCustomInput: false, timeout });
  onTestFinished(() => { panel.disposePresentation(); parent.remove(); frame.remove(); });
  panel.render();
  const region = within(parent).getByRole('region', { name: 'Question' });
  const scroll = vi.fn();
  region.scrollIntoView = scroll;
  return { popout, popoutFrames, mainFrames, panel, region, parent, resolve, scroll };
}

it('focuses a pop-out approval on its own frame without selecting the first option', () => {
  const h = mountPopoutApproval();
  h.mainFrames.release();
  expect(h.popout.document.activeElement).not.toBe(h.region);
  h.popoutFrames.release();
  expect(h.popout.document.activeElement).toBe(h.region);
  expect(h.scroll).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(h.region, { key: 'Enter' });
  expect(h.resolve).not.toHaveBeenCalled();
});

it('moves pending focus with a prompt returning from a closing pop-out', () => {
  const h = mountPopoutApproval();
  document.body.appendChild(h.parent);
  h.popout.dispatchEvent(new Event('pagehide'));
  h.popoutFrames.release();
  expect(h.scroll).not.toHaveBeenCalled();
  h.mainFrames.release();
  expect(document.activeElement).toBe(h.region);
  expect(h.scroll).toHaveBeenCalledTimes(1);
});

it('keeps counting in the main window after the pop-out closes', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const h = mountPopoutApproval({
      watch(update) { update(4000); return () => {}; },
      hold: async () => false,
    });
    const timer = within(h.region).getByRole('timer');
    expect(timer.textContent).toContain('4s');
    document.body.appendChild(h.parent);
    h.popout.dispatchEvent(new Event('pagehide'));
    h.popout.frameElement!.remove();
    vi.advanceTimersByTime(2000);
    expect(timer.textContent).toContain('2s');
    expect(h.resolve).not.toHaveBeenCalled();
    h.panel.disposePresentation();
  } finally { vi.useRealTimers(); }
});

it('cancels pending pop-out focus when the presentation detaches', () => {
  const h = mountPopoutApproval();
  const cancel = vi.spyOn(h.popout, 'cancelAnimationFrame');
  try {
    h.panel.disposePresentation();
    h.popout.dispatchEvent(new Event('pagehide'));
    h.mainFrames.release();
    h.popoutFrames.release();
    expect(h.scroll).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  } finally { cancel.mockRestore(); }
});

it.each([
  ['ArrowDown', 'Always allow'],
  ['ArrowUp', 'Allow once'],
])('keeps permission selection aligned with native focus before %s', (key, expected) => {
  const resolve = vi.fn();
  const panel = new InlineAskUserQuestion(document.body.createDiv(), {
    questions: [{
      question: 'Allow this command?', header: 'Permission',
      options: ['Deny', 'Allow once', 'Always allow'].map(label => ({ label })),
    }],
  }, resolve, undefined, { immediateSelect: true, showCustomInput: false });
  panel.render();
  const choice = within(document.body).getByRole('button', { name: 'Always allow' });
  // Native Tab navigation focuses choices without clicking them.
  choice.focus();
  fireEvent.keyDown(choice, { key });
  const root = within(document.body).getByRole('region', { name: 'Question' });
  expect(document.activeElement).toBe(root);
  fireEvent.keyDown(root, { key: 'Enter' });
  expect(resolve).toHaveBeenCalledWith({ 'Allow this command?': expected });
});

it.each([
  { immediateSelect: true, radios: 0 },
  { immediateSelect: false, radios: 2 },
])('marks options as a pending choice only when picking one does not act at once ($immediateSelect)', ({ immediateSelect, radios }) => {
  const parent = document.body.createDiv();
  new InlineAskUserQuestion(parent, {
    questions: [{ question: 'Allow this command?', options: ['Deny', 'Allow once'].map(label => ({ label })) }],
  }, vi.fn(), undefined, { immediateSelect, showCustomInput: false }).render();
  expect(within(parent).getByRole('button', { name: 'Allow once' })).toBeTruthy();
  expect(parent.querySelectorAll('.claudian-ask-radio')).toHaveLength(radios);
});

it('checks the multi-select custom answer as soon as text is typed', () => {
  const panel = new InlineAskUserQuestion(document.body.createDiv(), {
    questions: [{ question: 'Which checks?', isOther: true, multiSelect: true, options: [{ label: 'Lint' }] }],
  }, vi.fn());
  panel.render();
  const input = within(document.body).getByRole('textbox', { name: 'Which checks?' });
  const customRow = input.closest('.claudian-ask-custom-item')!;

  fireEvent.input(input, { target: { value: 'Typecheck' } });
  expect(customRow.querySelector('.claudian-ask-check')?.classList.contains('is-checked')).toBe(true);

  fireEvent.input(input, { target: { value: '' } });
  expect(customRow.querySelector('.claudian-ask-check')?.classList.contains('is-checked')).toBe(false);
});

it('submits a __proto__ question id as an own answer key with exact JSON', async () => {
  const resolve = vi.fn();
  const parent = document.body.createDiv();
  const panel = new InlineAskUserQuestion(parent, {
    questions: [{ id: '__proto__', question: 'Color?', options: [{ label: 'Blue' }, { label: 'Red' }] }],
  }, resolve, undefined, { showCustomInput: false });
  panel.render();
  const region = within(parent).getByRole('region', { name: 'Question' });

  fireEvent.click(within(region).getByRole('button', { name: 'Blue' }));
  fireEvent.click(within(region).getByRole('button', { name: 'Submit' }));
  // The review tab is the displayed confirmation of the chosen answer.
  expect(within(region).getByText('Blue')).toBeDefined();
  expect(await axe(region)).toHaveNoViolations();
  fireEvent.click(within(region).getByRole('button', { name: 'Submit answers' }));

  expect(resolve).toHaveBeenCalledTimes(1);
  const payload = resolve.mock.calls[0][0] as Record<string, unknown>;
  expect(Object.getOwnPropertyDescriptor(payload, '__proto__')).toMatchObject({ value: 'Blue', enumerable: true });
  expect(JSON.stringify(payload)).toBe('{"__proto__":"Blue"}');
  parent.remove();
});

it('immediately submits the native option value under an own __proto__ question-text key', () => {
  const resolve = vi.fn();
  const panel = new InlineAskUserQuestion(document.body.createDiv(), {
    questions: [{ question: '__proto__', options: [{ label: 'Blue', value: 'blue-id' }, { label: 'Red', value: 'red-id' }] }],
  }, resolve, undefined, { immediateSelect: true, showCustomInput: false });
  panel.render();

  fireEvent.click(within(document.body).getByRole('button', { name: 'Blue' }));

  expect(resolve).toHaveBeenCalledTimes(1);
  const payload = resolve.mock.calls[0][0] as Record<string, unknown>;
  expect(Object.getOwnPropertyDescriptor(payload, '__proto__')).toMatchObject({ value: 'blue-id', enumerable: true });
  expect(JSON.stringify(payload)).toBe('{"__proto__":"blue-id"}');
});

it('keeps multi-select and custom answers together in one own __proto__ reviewable array', () => {
  const resolve = vi.fn();
  const parent = document.body.createDiv();
  const panel = new InlineAskUserQuestion(parent, {
    questions: [{ id: '__proto__', question: 'Color?', multiSelect: true, isOther: true, options: [{ label: 'Blue' }, { label: 'Red' }] }],
  }, resolve);
  panel.render();
  const region = within(parent).getByRole('region', { name: 'Question' });

  fireEvent.click(within(region).getByRole('button', { name: 'Blue' }));
  fireEvent.click(within(region).getByRole('button', { name: 'Red' }));
  fireEvent.input(within(region).getByRole('textbox', { name: 'Color?' }), { target: { value: 'Green' } });
  fireEvent.click(within(region).getByRole('button', { name: 'Submit' }));
  expect(within(region).getByText('Blue, Red, Green')).toBeDefined();
  fireEvent.click(within(region).getByRole('button', { name: 'Submit answers' }));

  expect(resolve).toHaveBeenCalledTimes(1);
  const payload = resolve.mock.calls[0][0] as Record<string, unknown>;
  expect(Object.getOwnPropertyDescriptor(payload, '__proto__')).toMatchObject({ value: ['Blue', 'Red', 'Green'], enumerable: true });
  expect(JSON.stringify(payload)).toBe('{"__proto__":["Blue","Red","Green"]}');
  parent.remove();
});

it('delivers a custom scalar answer through the async onSubmit path', async () => {
  const resolve = vi.fn();
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  const parent = document.body.createDiv();
  const panel = new InlineAskUserQuestion(parent, {
    questions: [{ question: 'Color?', isOther: true, options: [{ label: 'Blue' }] }],
  }, resolve, undefined, { onSubmit });
  panel.render();
  const region = within(parent).getByRole('region', { name: 'Question' });

  fireEvent.input(within(region).getByRole('textbox', { name: 'Color?' }), { target: { value: 'Green' } });
  fireEvent.click(within(region).getByRole('button', { name: 'Submit' }));
  fireEvent.click(within(region).getByRole('button', { name: 'Submit answers' }));

  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0][0]).toEqual({ 'Color?': 'Green' });
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  expect(resolve.mock.calls[0][0]).toBe(onSubmit.mock.calls[0][0]);
  parent.remove();
});


it('localizes question chrome while submitting provider-authored options unchanged', async () => {
  const englishTitle = t('chat.questions.title');
  setLocale('zh-CN');
  const localizedTitle = t('chat.questions.title');
  expect(localizedTitle).not.toBe(englishTitle);
  const resolve = vi.fn();
  const parent = document.body.createDiv();
  const panel = new InlineAskUserQuestion(parent, {
    questions: [{ question: 'Which checks?', isOther: true, options: [{ label: 'Lint' }] }],
  }, resolve);
  try {
    panel.render();
    const region = within(parent).getByRole('region', { name: localizedTitle });
    expect(within(region).getByPlaceholderText(t('chat.questions.customAnswer'))).toBeDefined();
    fireEvent.click(within(region).getByRole('button', { name: 'Lint' }));
    fireEvent.click(within(region).getByRole('button', { name: t('chat.questions.submit') }));
    expect(within(region).getByText(t('chat.questions.ready'))).toBeDefined();
    expect(within(region).getByRole('button', { name: t('common.cancel') })).toBeDefined();
    expect(await axe(region)).toHaveNoViolations();
    fireEvent.click(within(region).getByRole('button', { name: t('chat.questions.submitAnswers') }));
    expect(resolve).toHaveBeenCalledWith({ 'Which checks?': 'Lint' });
  } finally {
    panel.destroy();
    parent.remove();
    setLocale('en');
  }
});


it('localizes plugin-owned approval prompts and returns stable decisions', async () => {
  const englishTitle = t('chat.approval.title');
  setLocale('zh-CN');
  const localizedTitle = t('chat.approval.title');
  expect(localizedTitle).not.toBe(englishTitle);
  const parent = document.body.createDiv();
  const interactions = new SessionInteractions({ getPromptParentEl: () => parent });
  try {
    const decision = interactions.requestApproval({
      interactionId: 'approval', toolName: 'Bash', description: 'Execute: npm test', decisionOptions: approvalDecisionOptions(),
    });
    const region = within(parent).getByRole('region', { name: localizedTitle });
    expect(within(region).getByText(t('chat.approval.question'))).toBeDefined();
    expect(within(region).getByRole('region', { name: t('chat.approval.details', { tool: 'Bash' }) }).textContent).toBe('Execute: npm test');
    expect(within(region).getByRole('button', { name: t('chat.approval.deny') })).toBeDefined();
    expect(within(region).getByRole('button', { name: t('chat.approval.alwaysAllow') })).toBeDefined();
    expect(await axe(region)).toHaveNoViolations();
    fireEvent.click(within(region).getByRole('button', { name: t('chat.approval.allowOnce') }));
    await expect(decision).resolves.toBe('Allow once');
  } finally {
    interactions.dismiss('approval');
    parent.remove();
    setLocale('en');
  }
});


it.each(['w', 's', 'i'])('leaves %s in a custom question answer to the native input', async key => {
  const messages = document.body.createDiv();
  const composer = document.body.createEl('textarea', { attr: { 'aria-label': 'Message' } });
  const navigation = new NavigationController({ getMessagesEl: () => messages, getInputEl: () => composer,
    getSettings: () => ({ scrollUpKey: 'w', scrollDownKey: 's', focusInputKey: 'i' }), isStreaming: () => true });
  const resolve = vi.fn();
  const panel = new InlineAskUserQuestion(messages, {
    questions: [{ question: 'Which task?', isOther: true, options: [{ label: 'Default' }] }],
  }, resolve);
  navigation.initialize();
  panel.render();
  try {
    const region = within(messages).getByRole('region', { name: 'Question' });
    await waitFor(() => expect(document.activeElement).toBe(region));
    const input = within(region).getByRole('textbox', { name: 'Which task?' });
    input.focus();
    messages.scrollTop = 100;
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(messages.scrollTop).toBe(100);
    // Input is the browser's editing event boundary; the actual question owner collects the answer.
    fireEvent.input(input, { target: { value: 'wise' } });
    expect(await axe(region)).toHaveNoViolations();
    fireEvent.click(within(region).getByRole('button', { name: 'Submit' }));
    fireEvent.click(within(region).getByRole('button', { name: 'Submit answers' }));
    expect(resolve).toHaveBeenCalledWith({ 'Which task?': 'wise' });
    messages.focus();
    fireEvent.keyDown(messages, { key: 'i' });
    expect(document.activeElement).toBe(composer);
  } finally { navigation.dispose(); panel.disposePresentation(); messages.remove(); composer.remove(); }
});


it.each(['textarea', 'select', 'contenteditable'] as const)('leaves navigation shortcuts inside an embedded %s control alone', kind => {
  const messages = document.body.createDiv();
  const composer = document.body.createEl('textarea', { attr: { 'aria-label': 'Message' } });
  const navigation = new NavigationController({ getMessagesEl: () => messages, getInputEl: () => composer,
    getSettings: () => ({ scrollUpKey: 'w', scrollDownKey: 's', focusInputKey: 'i' }), isStreaming: () => false });
  const editor = messages.createEl(kind === 'contenteditable' ? 'div' : kind, {
    attr: { 'aria-label': 'Embedded editor', tabindex: '0' },
  });
  if (kind === 'contenteditable') editor.setAttribute('contenteditable', 'true');
  const target = kind === 'contenteditable' ? editor.createSpan({ text: 'Editable child' }) : editor;
  navigation.initialize();
  try {
    editor.focus();
    messages.scrollTop = 100;
    for (const key of ['w', 's', 'i']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(editor);
      expect(messages.scrollTop).toBe(100);
    }
  } finally { navigation.dispose(); messages.remove(); composer.remove(); }
});

it('describes each choice with its visible description', () => {
  const panel = new InlineAskUserQuestion(document.body.createDiv(), {
    questions: [{
      question: 'Allow this command?', header: 'Permission',
      options: [
        { label: 'Allow once' },
        { label: 'Allow similar commands', description: 'Save a rule allowing commands that start with: npm run build' },
      ],
    }],
  }, vi.fn(), undefined, { immediateSelect: true, showCustomInput: false });
  panel.render();

  const view = within(document.body);
  expect(view.getByRole('button', {
    name: 'Allow similar commands',
    description: 'Save a rule allowing commands that start with: npm run build',
  })).toBeTruthy();
  expect(view.getByRole('button', { name: 'Allow once', description: '' })).toBeTruthy();
});
