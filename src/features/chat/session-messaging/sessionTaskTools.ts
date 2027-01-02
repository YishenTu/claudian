import { type NewSessionRecipient, newSessionSetup } from '@/core/messaging/MailboxFile';
import { dayOf, nextRun, type RepeatRule, timeOfDay } from '@/core/messaging/RepeatRule';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { profileSetupFromChat } from '@/core/providers/ProfileResolution';
import type { SessionToolManageTaskArgs, SessionToolTask } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationContext } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ListedTask, ScheduledPromptDraft } from '@/features/chat/session-messaging/ScheduledTasks';
import { assertResolvedOwner, assertSessionPermission, profiledSessionSetup, resolveNewSessionOptions } from '@/features/chat/session-messaging/sessionOptionResolution';

/** A task as an agent reads it, in the fields it would pass back to change it. */
export function describeTask(host: ChatFeatureHost, task: ListedTask): SessionToolTask {
  const base = {
    taskId: task.id, title: task.title, text: task.message.text, state: task.at === null ? 'paused' as const : 'active' as const,
    at: taskTime(task), ...(task.repeat && describeRepeat(task.repeat)),
  };
  if ('recipientId' in task) return { ...base, sessionId: task.recipientId };
  const { newSession } = task;
  if (!('profileId' in newSession)) return { ...base, ...newSession };
  const { profileId, provider, ...rest } = newSession;
  return { ...base, ...rest, ...(rest.model && { provider }), profile: host.profiles.get(profileId)?.name ?? null };
}

/** What a task becomes: what it was, with the given fields replaced. A new one takes on the caller's project. */
export function draftTask(
  host: ChatFeatureHost, args: SessionToolManageTaskArgs, task: ListedTask | undefined, caller: ConversationContext,
): ScheduledPromptDraft {
  const { title = task?.title, text = task?.message.text } = args;
  if (title === undefined || text === undefined) throw new Error('A new task needs "title" and "text".');
  return { title, text, ...resolveTime(args, task), ...resolveRecipient(host, args, task, caller) };
}

function describeRepeat(rule: RepeatRule) {
  return 'days' in rule ? { repeatDays: rule.days.join(',') } : { repeatMinutes: rule.everyMinutes };
}

/** When a task runs next, or would if it were not paused. */
function taskTime(task: ListedTask): string { return task.at ?? nextRun(task.repeat).toISOString(); }

function resolveTime(args: SessionToolManageTaskArgs, task: ListedTask | undefined) {
  const at = args.at ?? (task && taskTime(task));
  if (at === undefined) throw new Error('A new task needs "at".');
  const saved = task?.repeat;
  const repeat = args.repeat === undefined ? saved : args.repeat;
  if (!repeat) return { at };
  // Counted from the run that is next, so another interval does not move it.
  if ('everyMinutes' in repeat) return { repeat: { everyMinutes: repeat.everyMinutes, start: at } };
  const { days } = repeat;
  // Other days alone keep the time and the first day.
  if (args.at === undefined && saved && 'days' in saved) return { repeat: { ...saved, days } };
  const start = new Date(at);
  return { repeat: { days, time: timeOfDay(start), from: dayOf(start) } };
}

function resolveRecipient(
  host: ChatFeatureHost, args: SessionToolManageTaskArgs, task: ListedTask | undefined, caller: ConversationContext,
): { readonly recipientId: string } | { readonly newSession: NewSessionRecipient } {
  const { sessionId, profile, provider, model, reasoning, permissionMode } = args;
  if (sessionId !== undefined) return { recipientId: sessionId };
  const choosesSetup = [profile, provider, model, reasoning, permissionMode].some(value => value !== undefined);
  if (task && 'recipientId' in task && !choosesSetup && args.projectId === undefined) return { recipientId: task.recipientId };
  const saved = task && 'newSession' in task ? task.newSession : undefined;
  let projectId = args.projectId ?? undefined;
  if (args.projectId === undefined) {
    if (saved) projectId = saved.projectId;
    else {
      assertResolvedOwner(caller);
      const project = host.projects.get(caller.projectId);
      if (project && !project.isArchived) projectId = project.id;
    }
  }
  const setup = saved && !choosesSetup ? saved : resolveSetup(host, args, saved);
  return { newSession: { ...setup, projectId } };
}

/** Saved with the task, so later changes to the defaults do not affect it. */
function resolveSetup(host: ChatFeatureHost, args: SessionToolManageTaskArgs, saved: NewSessionRecipient | undefined) {
  // Agents can echo a task's current profile name when editing just the text.
  let previous = saved;
  if (previous && args.profile !== undefined) {
    const named = typeof args.profile === 'string' ? host.profiles.lookupByName(args.profile) : undefined;
    if (named?.status !== 'found' || !('profileId' in previous) || named.profile.id !== previous.profileId) previous = undefined;
  }
  const keepModel = args.model === undefined;
  const profileId = previous && 'profileId' in previous ? previous.profileId : undefined;
  const options = {
    profile: profileId ? undefined : args.profile, profileId,
    provider: args.provider ?? (keepModel || !profileId ? previous?.provider : undefined),
    model: args.model ?? previous?.model,
    reasoning: args.reasoning ?? (keepModel ? previous?.reasoning : undefined),
  };
  const resolved = resolveNewSessionOptions(host, options, previous ? 'saved' : 'new');
  const { providerId, selectedModel, selectedReasoning } = resolved;
  if ('profileId' in resolved) {
    return profiledSessionSetup(host, previous, {
      profileId: resolved.profileId, provider: providerId, model: options.model ? selectedModel : undefined,
      reasoning: options.reasoning, permissionMode: args.permissionMode,
    });
  }
  const retained = providerId === previous?.provider ? previous : undefined;
  const permissionMode = args.permissionMode ?? retained?.permissionMode;
  assertSessionPermission(providerId, permissionMode);
  return newSessionSetup(profileSetupFromChat(providerId, getChatSettingsSnapshot(host.settings, providerId, selectedModel, {
    selectedReasoning: args.reasoning ?? retained?.reasoning ?? selectedReasoning,
    selectedPermissionMode: permissionMode,
  })));
}
