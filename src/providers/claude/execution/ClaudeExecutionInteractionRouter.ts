import type {
  CanUseTool,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';

import { t } from '@/i18n/i18n';
import { isRecord } from '@/utils/plainData';

import {
  type PendingInteraction,
  PendingInteractionLedger,
  type ProviderApprovalChoice,
  type ProviderInteractionDismissReason,
  type ProviderInteractionPort,
  resolveApprovalChoice,
} from '../../../core/execution';
import { getActionDescription } from '../../../core/security/approvalRules';
import {
  TOOL_ASK_USER_QUESTION,
} from '../../../core/tools/toolNames';
import { CLAUDE_SESSION_TOOL_PREFIX } from '../normalization/claudeSessionToolNames';

export type ClaudeInteractionScope =
  | {
    readonly owned: true;
    readonly turnId: string;
    readonly release?: () => void;
  }
  | {
    readonly owned: false;
    readonly interrupt: boolean;
  };

export interface ClaudeExecutionInteractionDeps {
  readonly interactionPort: ProviderInteractionPort;
  readonly sessionInstanceId: string;
  readonly acquireInteractionScope: (options: {
    readonly toolUseId: string;
    readonly agentId?: string;
  }) => ClaudeInteractionScope;
  readonly isToolAllowed: (toolName: string) => boolean;
  readonly onToolBlocked: (toolUseId: string) => void;
}

export class ClaudeExecutionInteractionRouter {
  private readonly pending: PendingInteractionLedger;

  constructor(private readonly deps: ClaudeExecutionInteractionDeps) {
    this.pending = new PendingInteractionLedger(deps.interactionPort);
  }

  readonly canUseTool: CanUseTool = async (
    toolName,
    input,
    options,
  ): Promise<PermissionResult> => {
    if (toolName.startsWith(CLAUDE_SESSION_TOOL_PREFIX)) {
      return { behavior: 'allow', updatedInput: input };
    }
    if (!this.deps.isToolAllowed(toolName)) {
      return {
        behavior: 'deny',
        message: `Tool "${toolName}" is not allowed by this execution policy.`,
      };
    }

    if (options.signal.aborted) {
      return {
        behavior: 'deny',
        message: 'User interrupted.',
        interrupt: true,
      };
    }

    const scope = this.deps.acquireInteractionScope({
      toolUseId: options.toolUseID,
      agentId: options.agentID,
    });
    if (!scope.owned) {
      return {
        behavior: 'deny',
        message: 'No current Claude Code turn owns this interaction.',
        interrupt: scope.interrupt,
      };
    }

    const interactionId = this.#getInteractionId(options.toolUseID);
    const pending = this.pending.begin(interactionId);
    if (!pending) {
      scope.release?.();
      return {
        behavior: 'deny',
        message: `Interaction "${interactionId}" is already pending.`,
      };
    }

    let dismissReason: ProviderInteractionDismissReason = 'native-rejected';
    try {
      const identity = {
        interactionId,
        sessionInstanceId: this.deps.sessionInstanceId,
        turnId: scope.turnId,
      };

      if (toolName === TOOL_ASK_USER_QUESTION) {
        const questionInput = addCustomAnswerSupport(input);
        const response = await this.deps.interactionPort.askUserQuestion({
          ...identity,
          kind: 'question',
          input: questionInput,
        }, options.signal);
        this.#assertCurrentResponse(pending, response.interactionId);
        dismissReason = 'resolved';
        if (response.answers === null) {
          return {
            behavior: 'deny',
            message: 'User declined to answer.',
            interrupt: true,
          };
        }
        return {
          behavior: 'allow',
          updatedInput: {
            ...questionInput,
            answers: response.answers,
          },
        };
      }

      const canPersistApproval = !options.suppressAlwaysAllowRule && Boolean(options.suggestions?.length);
      const choices: ProviderApprovalChoice<'deny' | 'allow' | 'allow-always'>[] = [
        { option: { label: t('chat.approval.deny'), value: 'deny', decision: 'deny' }, reply: 'deny' },
        { option: { label: t('chat.approval.allowOnce'), value: 'allow', decision: 'allow' }, reply: 'allow' },
      ];
      // Claude Code owns how suggested permission updates are persisted.
      if (canPersistApproval) {
        choices.push({
          option: { label: t('chat.approval.alwaysAllow'), value: 'allow-always', decision: 'allow-always' },
          reply: 'allow-always',
        });
      }
      const response = await this.deps.interactionPort.requestApproval({
        ...identity,
        kind: 'approval',
        toolName,
        input,
        description: getActionDescription(toolName, input),
        decisionReason: options.decisionReason,
        blockedPath: options.blockedPath,
        decisionOptions: choices.map(choice => choice.option),
      }, options.signal);
      this.#assertCurrentResponse(pending, response.interactionId);
      dismissReason = 'resolved';
      if (response.value === null) {
        return {
          behavior: 'deny',
          message: 'User interrupted.',
          interrupt: true,
        };
      }
      const reply = resolveApprovalChoice(choices, response.value);
      if (reply === 'allow') {
        return {
          behavior: 'allow',
          updatedInput: input,
          decisionClassification: 'user_temporary',
        };
      }
      if (reply === 'allow-always') {
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: options.suggestions,
          decisionClassification: 'user_permanent',
        };
      }
      this.deps.onToolBlocked(options.toolUseID);
      return {
        behavior: 'deny',
        message: 'User denied this action.',
        interrupt: false,
      };
    } catch (error) {
      if (error instanceof StaleClaudeInteractionResponseError) {
        return {
          behavior: 'deny',
          message: error.message,
          interrupt: true,
        };
      }
      return {
        behavior: 'deny',
        message: error instanceof Error
          ? `Interaction failed: ${error.message}`
          : 'Interaction failed.',
        interrupt: options.signal.aborted || pending.signal.aborted,
      };
    } finally {
      this.pending.settle(
        pending,
        options.signal.aborted ? 'cancelled' : dismissReason,
      );
      scope.release?.();
    }
  };

  dismissAll(reason: ProviderInteractionDismissReason): void {
    this.pending.dismissAll(reason);
  }

  #assertCurrentResponse(pending: PendingInteraction, responseId: string): void {
    if (responseId !== pending.interactionId) {
      throw new StaleClaudeInteractionResponseError(
        `Stale interaction response: expected "${pending.interactionId}", received "${responseId}".`,
      );
    }
    if (this.pending.isStaleResponse(pending, { interactionId: responseId })) {
      throw new StaleClaudeInteractionResponseError(
        `Stale interaction response: "${pending.interactionId}" was already dismissed.`,
      );
    }
  }

  #getInteractionId(nativeToolUseId: string): string {
    return `claude:${this.deps.sessionInstanceId}:${nativeToolUseId}`;
  }
}

class StaleClaudeInteractionResponseError extends Error {}

function addCustomAnswerSupport(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const copy = {
    ...input,
  };
  if (!Array.isArray(input.questions)) {
    return copy;
  }
  const questions: unknown[] = input.questions;
  copy.questions = questions.map((question) => (
    isRecord(question) && !('isOther' in question)
      ? { ...question, isOther: true }
      : question
  ));
  return copy;
}
