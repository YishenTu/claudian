import { ContextUsageMeter } from '@/features/chat/composer/toolbar/ContextUsageMeter';
import { PermissionToggle } from '@/features/chat/composer/toolbar/PermissionToggle';
import type { ToolbarCallbacks } from '@/features/chat/composer/toolbar/types';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { ToolbarMenuGroup, type ToolbarMenus } from '@/shared/toolbar/ToolbarMenu';

export function createInputToolbar(
  parentEl: HTMLElement,
  callbacks: ToolbarCallbacks,
): {
  modelSelector: ModelSelector;
  contextUsageMeter: ContextUsageMeter;
  menus: ToolbarMenus;
  permissionToggle: PermissionToggle;
} {
  const menuGroup = new ToolbarMenuGroup();
  const modelSelector = new ModelSelector(parentEl, callbacks, menuGroup);
  // The context gauge sits right after the model picker.
  const contextUsageMeter = new ContextUsageMeter(parentEl, callbacks, menuGroup);
  // Permission is the last control; CSS pushes it to the toolbar's far end.
  const permissionToggle = new PermissionToggle(parentEl, callbacks, menuGroup);

  return {
    modelSelector,
    contextUsageMeter,
    menus: menuGroup,
    permissionToggle,
  };
}
