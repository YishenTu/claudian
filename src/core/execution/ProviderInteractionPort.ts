import type {
  ApprovalDecision,
  AskUserAnswers,
} from '../types';

export interface ProviderInteractionIdentity {
  readonly interactionId: string;
  readonly sessionInstanceId: string;
  readonly turnId: string;
}

export type ProviderActionKind = 'command' | 'file-change' | 'network' | 'tool' | 'terminal-input' | 'permissions';

/** Display parts of the action an option stands for; the option's label stays its complete text. */
export interface ProviderActionSummary {
  readonly kind: ProviderActionKind;
  readonly subject: string;
  readonly location?: string;
}

export interface ProviderApprovalDecisionOption {
  readonly label: string;
  readonly description?: string;
  /** Identifies the option in the answer; unique within a request. */
  readonly value: string;
  /** Scripting metadata (docs/plugin-api.md); routers decode the answer by `value`, never by this tag. */
  readonly decision?: ApprovalDecision;
  readonly action?: ProviderActionSummary;
}

/** An offered option paired with the native reply it sends. */
export interface ProviderApprovalChoice<Reply> {
  readonly option: ProviderApprovalDecisionOption;
  readonly reply: Reply;
}

/** The provider owns expiry. A confirmed hold stops the countdown without answering. */
export interface ProviderInteractionTimeout {
  watch(update: (remainingMs: number | null) => void): () => void;
  hold(): Promise<boolean>;
}

export interface ProviderApprovalInteractionRequest
  extends ProviderInteractionIdentity {
  readonly kind: 'approval';
  readonly timeout?: ProviderInteractionTimeout;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly description: string;
  readonly decisionReason?: string;
  readonly blockedPath?: string;
  /** The native choices, in native order; Claudian invents none for a provider. */
  readonly decisionOptions: readonly ProviderApprovalDecisionOption[];
  /** Set only by feature-originated pickers whose every option carries an `action`. */
  readonly presentation?: 'action-picker';
}

export interface ProviderApprovalInteractionResponse {
  readonly interactionId: string;
  /** The selected option's `value`; null when the request was dismissed or cancelled. */
  readonly value: string | null;
}

export interface ProviderQuestionInteractionRequest
  extends ProviderInteractionIdentity {
  readonly kind: 'question';
  readonly timeout?: ProviderInteractionTimeout;
  readonly presentation?: 'acknowledgement';
  readonly input: Readonly<Record<string, unknown>>;
}

export interface ProviderQuestionInteractionResponse {
  readonly interactionId: string;
  readonly answers: AskUserAnswers | null;
}

export type ProviderInteractionDismissReason =
  | 'resolved'
  | 'cancelled'
  | 'session-disposed'
  | 'conversation-switched'
  | 'provider-transition'
  | 'superseded'
  | 'native-rejected';

/**
 * Feature-owned bidirectional interaction boundary.
 *
 * Every response echoes its request identity. Providers retain native-to-local
 * identity maps and reject stale or cross-turn native resolutions.
 */
export interface ProviderInteractionPort {
  requestApproval(
    request: ProviderApprovalInteractionRequest,
    signal: AbortSignal,
  ): Promise<ProviderApprovalInteractionResponse>;
  askUserQuestion(
    request: ProviderQuestionInteractionRequest,
    signal: AbortSignal,
  ): Promise<ProviderQuestionInteractionResponse>;
  dismissInteraction(
    interactionId: string,
    reason: ProviderInteractionDismissReason,
  ): void;
}

/** The reply of the offered option an answer selects; undefined for a dismissal or a value nothing offered. */
export function resolveApprovalChoice<Reply>(
  choices: readonly ProviderApprovalChoice<Reply>[],
  value: string | null,
): Reply | undefined {
  return value === null ? undefined : choices.find(choice => choice.option.value === value)?.reply;
}
