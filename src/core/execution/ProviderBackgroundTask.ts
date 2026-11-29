/** What a background task is running, as far as presentation needs to tell them apart. */
export type ProviderBackgroundTaskKind = 'agent' | 'shell' | 'monitor' | 'workflow' | 'other';

/**
 * Display-only projection of one live provider-native background task. The provider
 * session owns the live set; nothing here is persisted or drives execution policy.
 */
export interface ProviderBackgroundTask {
  readonly id: string;
  readonly kind: ProviderBackgroundTaskKind;
  readonly description: string;
  /** Agent type of an agent task, such as `general-purpose`. */
  readonly agentType?: string;
  /** Live task that launched this one; absent when the main thread did. */
  readonly parentId?: string;
  /** Tool call that launched the task, once the provider has reported it. */
  readonly toolCallId?: string;
  /** Epoch milliseconds when the session first saw the task running. */
  readonly since: number;
}

/** The end of a background shell or monitor's output, as the provider can read it while it runs. */
export interface ProviderBackgroundTaskOutput {
  readonly output: string;
  /** The output holds only the end of a longer output. */
  readonly truncated: boolean;
}
