import {
  buildPermissionModeOptions,
  createPermissionModePolicy,
  type ProviderPermissionModeDefinition,
} from '../../core/providers/permissionModes';
import type { ProviderPermissionModeOption } from '../../core/providers/types';
import type { ACPToolKind } from '../acp';

/** Stored values in menu order. */
const KIRO_PERMISSION_MODES: readonly ProviderPermissionModeDefinition[] = Object.freeze([
  {
    value: 'yolo',
    label: 'YOLO',
    description: 'Accept all tool calls without asking',
    bypassesApprovals: true,
  },
  { value: 'normal', label: 'Safe', description: 'Ask before every tool use' },
  {
    value: 'plan',
    label: 'Plan',
    description: 'Review a plan; file edits and commands are blocked until you switch modes',
  },
]);

export const KIRO_PERMISSION_MODE_POLICY = createPermissionModePolicy(KIRO_PERMISSION_MODES, {
  fallbackValue: 'normal',
  defaultValue: 'normal',
});

export function getKiroPermissionModeOptions(): ProviderPermissionModeOption[] {
  return buildPermissionModeOptions(KIRO_PERMISSION_MODES);
}

/** Tool kinds that change the vault or run commands; Plan mode blocks these outright. */
const MUTATING_TOOL_KINDS: ReadonlySet<ACPToolKind> = new Set(['edit', 'delete', 'move', 'execute']);

export type KiroPermissionDecision = 'allow' | 'ask' | 'reject';

/**
 * Decides a tool permission request from the selected mode alone, before any user prompt.
 *
 * `kiro-cli`'s ACP session modes (if any) are not assumed to carry YOLO/Plan semantics — Claudian's
 * own Grok provider found that a native agent's `session/set_mode` IDs do not reliably describe its
 * permission behavior. So, like Grok, Kiro's modes are enforced entirely on the client side through
 * ACP's standard `session/request_permission` channel:
 * - `yolo` answers every request itself, approving it.
 * - `plan` rejects any tool whose ACP `kind` mutates the vault or runs a command, and otherwise asks.
 * - `normal` always asks.
 *
 * This is a deliberate deviation from the literal `--trust-all-tools` / "plan mode flag" wording in
 * the requirements: passing an unverified `kiro-cli` launch flag risks breaking every session if the
 * flag name or behavior differs from what was assumed, where the ACP permission channel is guaranteed
 * by the protocol and works whether or not such flags exist.
 */
export function decideKiroPermission(
  permissionMode: string | undefined,
  toolKind: ACPToolKind | null | undefined,
): KiroPermissionDecision {
  if (permissionMode === 'yolo') return 'allow';
  if (permissionMode === 'plan' && toolKind && MUTATING_TOOL_KINDS.has(toolKind)) return 'reject';
  return 'ask';
}
