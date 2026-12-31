import type { UndeliveredMessageCount } from '../messaging/messageDelivery';
import type {
  SessionToolContextArgs,
  SessionToolContextResult,
  SessionToolCreateSessionArgs,
  SessionToolDeletedTask,
  SessionToolDestinations,
  SessionToolInboxArgs,
  SessionToolInboxResult,
  SessionToolListDestinationsArgs,
  SessionToolManageTaskArgs,
  SessionToolProfile,
  SessionToolReadSessionArgs,
  SessionToolReadSessionResult,
  SessionToolScheduledMessageResult,
  SessionToolSendMessageArgs,
  SessionToolSendMessageResult,
  SessionToolTask,
} from '../session-tools/sessionToolSpecs';
import type { ProviderToolPolicy } from './ProviderExecutionRequest';

type SessionToolResponse<T> = Promise<T & { readonly undeliveredMessages?: readonly UndeliveredMessageCount[] }>;

/**
 * Feature-owned session tools, bound to the calling main chat session.
 *
 * The port is opaque: it exposes no conversation identity. Its presence on a
 * session configuration is what makes the session a main chat. Each call takes
 * decoded arguments and the signal of the run that owns the native call. Rejections carry
 * model-facing messages.
 */
export interface ProviderSessionToolPort {
  inbox(args: SessionToolInboxArgs, signal: AbortSignal): SessionToolResponse<SessionToolInboxResult>;
  context(args: SessionToolContextArgs, signal: AbortSignal): SessionToolResponse<SessionToolContextResult>;
  listProfiles(signal: AbortSignal): SessionToolResponse<{ profiles: SessionToolProfile[] }>;
  create(args: SessionToolCreateSessionArgs, signal: AbortSignal): SessionToolResponse<SessionToolSendMessageResult>;
  list(args: SessionToolListDestinationsArgs, signal: AbortSignal): SessionToolResponse<SessionToolDestinations>;
  send(args: SessionToolSendMessageArgs, signal: AbortSignal): SessionToolResponse<SessionToolSendMessageResult | SessionToolScheduledMessageResult>;
  listTasks(signal: AbortSignal): SessionToolResponse<{ tasks: SessionToolTask[] }>;
  manageTask(args: SessionToolManageTaskArgs, signal: AbortSignal): SessionToolResponse<SessionToolTask | SessionToolDeletedTask>;
  read(args: SessionToolReadSessionArgs, signal: AbortSignal): SessionToolResponse<SessionToolReadSessionResult>;
}

/** Session tools are callable only under the default request policy, whatever the native approval mode. */
export function isSessionToolPolicyAllowed(policy: ProviderToolPolicy | undefined): boolean {
  return policy?.kind === 'provider-default';
}
