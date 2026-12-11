import {
  buildPermissionModeOptions,
  createPermissionModePolicy,
  type ProviderPermissionModeDefinition,
} from '../../core/providers/permissionModes';
import type { ProviderPermissionModeOption } from '../../core/providers/types';

const ROVO_PERMISSION_MODES: readonly ProviderPermissionModeDefinition[] = Object.freeze([
  { value: 'normal', label: 'Default', description: 'Ask before edits and commands' },
  {
    value: 'ask',
    label: 'Read-only',
    description: 'Read-only exploration without edits or commands',
  },
  {
    value: 'acceptEdits',
    label: 'Accept edits',
    description: 'Approve file edits without asking',
  },
  {
    value: 'yolo',
    label: 'YOLO',
    description: 'Allow all file operations and bash commands without asking',
    bypassesApprovals: true,
  },
]);

export const ROVO_PERMISSION_MODE_POLICY = createPermissionModePolicy(ROVO_PERMISSION_MODES, {
  fallbackValue: 'normal',
  defaultValue: 'normal',
});

export function getRovoPermissionModeOptions(): ProviderPermissionModeOption[] {
  return buildPermissionModeOptions(ROVO_PERMISSION_MODES);
}

/** Maps a Claudian permission mode to Rovo ACP's native `modeId` (`default` | `ask` | `YOLO`). */
export function resolveRovoNativeMode(permissionMode: string | undefined): 'ask' | 'default' | 'YOLO' {
  if (permissionMode === 'ask') return 'ask';
  if (permissionMode === 'yolo') return 'YOLO';
  return 'default';
}

export function shouldAutoApproveRovoPermission(
  permissionMode: string | undefined,
  toolKind: string | null | undefined,
): boolean {
  if (permissionMode === 'yolo') return true;
  return permissionMode === 'acceptEdits' && toolKind === 'edit';
}
