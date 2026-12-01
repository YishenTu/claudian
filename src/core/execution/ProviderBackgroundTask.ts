/** What a background task is running, as far as presentation needs to tell them apart. */
export type ProviderBackgroundTaskKind = 'agent' | 'shell' | 'monitor' | 'workflow' | 'other';

/**
 * Display-only projection of one live provider-native background task. The provider
 * session owns the live set; nothing here is persisted or drives execution policy.
 */
export interface ProviderBackgroundTask {
  /** Unique within the session's live set and stable while the task runs. */
  readonly id: string;
  readonly kind: ProviderBackgroundTaskKind;
  readonly description: string;
  /** Agent type of an agent task, such as `general-purpose`. */
  readonly agentType?: string;
  /**
   * Task that launched this one; absent when the main thread did. Kept after that task stops
   * running and leaves the set, so the task stays hidden under it rather than shown top level.
   */
  readonly parentId?: string;
  /**
   * Native identity of an agent task: the value the transcript stores as `SubagentInfo.agentId`
   * for the agent's spawn and continuation calls. Absent when the provider cannot name it yet.
   */
  readonly agentId?: string;
  /** Id of the transcript tool card that launched an agent task, once the provider can name it. */
  readonly toolCallId?: string;
  /** Epoch milliseconds when the task started, or when the session first saw it running. */
  readonly since: number;
}
