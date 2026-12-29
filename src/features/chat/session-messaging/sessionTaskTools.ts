import { type NewSessionRecipient, newSessionSetup } from '@/core/messaging/MailboxFile';
import { dayOf, nextRun, type RepeatRule, timeOfDay } from '@/core/messaging/RepeatRule';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { profileSetupFromChat } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { SessionToolManageTaskArgs, SessionToolTask } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationContext } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ListedTask, ScheduledPromptDraft } from '@/features/chat/session-messaging/ScheduledTasks';
import { assertResolvedOwner, resolveNewSessionOptions } from '@/features/chat/session-messaging/sessionOptionResolution';

/** A task as an agent reads it, in the fields it would pass back to change it. */
export function describeTask(host: ChatFeatureHost, task: ListedTask): SessionToolTask {
  const base = {
    taskId: task.id, title: task.title, text: task.message.text, state: task.at === null ? 'paused' as const : 'active' as const,
    at: taskTime(task), ...(task.repeat && describeRepeat(task.repeat)),
  };
  if ('recipientId' in task) return { ...base, sessionId: task.recipientId };
  const { newSession } = task;
  if (!('profileId' in newSession)) return { ...base, ...newSession };
  const { profileId, ...rest } = newSession;
  return { ...base, ...rest, profile: host.profiles.get(profileId)?.name ?? null };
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
  const previous = saved && args.profile === undefined ? readSetup(host, saved, args.provider) : undefined;
  const resolved = resolveNewSessionOptions(host, {
    profile: args.profile, provider: args.provider ?? previous?.provider, model: args.model ?? previous?.model,
    reasoning: args.reasoning,
  });
  if ('profileId' in resolved) return { profileId: resolved.profileId };
  const { providerId, selectedModel, selectedReasoning } = resolved;
  const modes = ProviderRegistry.getModelPolicy(providerId).permissionModes?.values ?? [];
  if (args.permissionMode !== undefined && !modes.includes(args.permissionMode)) {
    throw new Error(`Unknown permissionMode "${args.permissionMode}" for ${providerId}. Available: ${modes.join(', ') || 'none'}`);
  }
  // An effort the model does not offer becomes its default.
  return newSessionSetup(profileSetupFromChat(providerId, getChatSettingsSnapshot(host.settings, providerId, selectedModel, {
    selectedReasoning: args.reasoning ?? previous?.reasoning ?? selectedReasoning,
    selectedPermissionMode: args.permissionMode ?? previous?.permissionMode,
  })));
}

/** The setup a change starts from; none when the change names another provider. */
function readSetup(host: ChatFeatureHost, saved: NewSessionRecipient, provider: string | undefined) {
  if (!('profileId' in saved)) return provider === undefined || provider === saved.provider ? saved : undefined;
  const profile = host.profiles.get(saved.profileId);
  if (!profile && provider === undefined) throw new Error('The profile no longer exists. Choose another, or a provider and model.');
  if (!profile || (provider !== undefined && provider !== profile.providerId)) return undefined;
  const { providerId, model, reasoning, permissionMode } = profile;
  return { provider: providerId, model, reasoning: reasoning ?? undefined, permissionMode: permissionMode ?? undefined };
}
