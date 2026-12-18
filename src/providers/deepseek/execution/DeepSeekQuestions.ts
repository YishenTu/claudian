import type { ProviderInteractionIdentity, ProviderInteractionPort, ProviderInteractionTimeout } from '@/core/execution';
import { t } from '@/i18n/i18n';
import { isRecord } from '@/utils/plainData';

import type { DeepSeekRemoteClient } from '../remote/DeepSeekRemoteClient';

/** A blocking question's timeout is independent of the foreground wait on a timed ask_user_question call. */
function questionTimeout(client: DeepSeekRemoteClient, agentId: string, timeout: unknown, signal: AbortSignal): ProviderInteractionTimeout | undefined {
  if (!isRecord(timeout) || typeof timeout.id !== 'string') return undefined;
  const args = { agentId, id: timeout.id };
  return {
    watch: update => client.subscribe('userQuestions/watchTimeout', args, frame => {
      if (!isRecord(frame)) return;
      if (frame.held === true) update(null);
      else if (typeof frame.remainingMs === 'number' && Number.isFinite(frame.remainingMs)) update(frame.remainingMs);
    }, () => { /* The stream ends on hold or expiry. Only the native cancel event dismisses the request. */ }),
    hold: async () => {
      try { return await client.call('userQuestions/holdTimeout', args, { signal }) === true; }
      catch { return false; } // A failed hold leaves the native deadline in force.
    },
  };
}

export async function requestDeepSeekQuestions(
  port: ProviderInteractionPort, client: DeepSeekRemoteClient, agentId: string, identity: ProviderInteractionIdentity,
  request: Record<string, unknown>, signal: AbortSignal,
) {
  const timeout = questionTimeout(client, agentId, request.timeout, signal);
  const questions = Array.isArray(request.questions) ? request.questions.filter(isRecord) : [];
  const single = questions.length === 1 ? questions[0] : undefined;
  // Desktop asks for application and system-input consent through user questions. Labels are the wire values,
  // including the distinct persistent choices. Never translate them back from a generic approval decision.
  if (single && isRecord(single.intent) && single.intent.kind === 'approval') {
    const decisionOptions = Array.isArray(single.options) ? single.options.filter(isRecord).flatMap(option =>
      typeof option.label === 'string' ? [{ label: option.label, value: option.label }] : []) : [];
    const answer = await port.requestApproval({
      ...identity, kind: 'approval', timeout, input: {},
      toolName: single.id === 'cua-app-access' || single.id === 'cua-system-input' ? t('chat.approval.computerUse') : t('chat.approval.deepseekTool'),
      description: typeof single.question === 'string' ? single.question : t('chat.approval.deepseekRequest'),
      decisionReason: typeof single.detail === 'string' ? single.detail : undefined,
      decisionOptions,
    }, signal);
    // An empty selection records a denial for the session. Dismissing the prompt must allow a later request.
    if (answer.value === null) {
      return { answer, outcome: { kind: 'rejected', error: {
        name: 'UserQuestionError', code: 'ASK_CANCELLED', message: 'the user cancelled ask_user_question',
      } } };
    }
    const selected = decisionOptions.filter(option => option.value === answer.value).map(option => option.value);
    return { answer, outcome: { kind: 'result', value: { answers: [{ id: single.id, selected }] } } };
  }

  const notice = single?.id === 'cua-first-use' && typeof single.detail === 'string' && single.intent === undefined
    && Array.isArray(single.options) && single.options.length === 1 && single.multiSelect !== true;
  const input = { ...request, questions: questions.map(question => ({ ...question, isOther: !notice })) };
  const answer = await port.askUserQuestion({
    ...identity, kind: 'question', input, timeout, ...(notice ? { presentation: 'acknowledgement' } : {}),
  }, signal);
  return { answer, outcome: { kind: 'result', value: questionAnswers(request, answer.answers) } };
}

function questionAnswers(request: Record<string, unknown>, answers: Record<string, string | string[]> | null): unknown {
  return { answers: Array.isArray(request.questions) ? request.questions.filter(isRecord).map(question => {
    const id = typeof question.id === 'string' ? question.id : '';
    const text = typeof question.question === 'string' ? question.question : '';
    // Own-key reads keep inherited entries out; the string check and ?? retain the
    // original question-text fallback, including an own empty-string text key.
    const value = (answers && Object.hasOwn(answers, id) ? answers[id] : undefined)
      ?? (answers && typeof question.question === 'string' && Object.hasOwn(answers, text) ? answers[text] : undefined);
    const values = Array.isArray(value) ? value : value ? [value] : [];
    const options = Array.isArray(question.options) ? question.options.filter(isRecord).map(option => option.label) : [];
    const selected = values.filter(value => options.includes(value));
    const custom = values.filter(value => !options.includes(value)).join('\n');
    return { id, selected, ...(custom ? { custom } : {}) };
  }) : [] };
}
