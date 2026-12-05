import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { TranscriptFollow } from '@/features/chat/rendering/TranscriptFollow';
import type { ChatState } from '@/features/chat/state/ChatState';
import type { TabComposerPort, TabLinkedContentPort, TabPlacementPort, TabTranscriptPlacement } from '@/features/chat/tabs/ChatTab';
import type { TabRuntimeControllerBundle } from '@/features/chat/tabs/runtime/TabRuntimeConstruction';
import { refreshTabContextUsage } from '@/features/chat/tabs/tabProviderUI';
import type { AssembledTabRuntime, TabDOMElements, TabUIComponents } from '@/features/chat/tabs/types';
import type { ZenPresentationPort } from '@/features/chat/zen/types';

export interface TabRuntimePorts {
  readonly composer: TabComposerPort;
  readonly linkedContent: TabLinkedContentPort;
  readonly placement: TabPlacementPort;
  readonly zenPresentation: ZenPresentationPort;
  refreshProviderControls(): void;
}

/** Builds the host-view surface of a tab over its assembled UI, DOM, and controllers. */
export function buildTabRuntimePorts(
  dom: TabDOMElements,
  ui: TabUIComponents,
  controllerBundle: Pick<TabRuntimeControllerBundle, 'controllers' | 'renderer'>,
  plugin: ChatFeatureHost,
  getRuntime: () => AssembledTabRuntime,
): TabRuntimePorts {
  const { controllers, renderer } = controllerBundle;
  return {
    zenPresentation: createTabZenPresentation(() => getRuntime().state, dom.messagesEl, renderer.follow),
    composer: createTabComposerPort(dom.inputEl, ui),
    linkedContent: ui.linkedContentController,
    placement: createTabPlacementPort(dom, {
      setChipHost: (hostEl) => {
        controllers.sideChatController.setCollapsedHost(hostEl);
        controllers.backgroundTasks.setChipHost(hostEl);
      },
      setBackgroundTasksPanelHost: hostEl => controllers.backgroundTasks.setPanelHost(hostEl),
      setBackgroundTasksPresented: presented => controllers.backgroundTasks.setPresented(presented),
      setFullHeightHost: hostEl => controllers.fullHeight.setHost(hostEl),
    }),
    refreshProviderControls: () => {
      refreshTabContextUsage(getRuntime());
      ui.modelSelector.updateDisplay();
      ui.modelSelector.renderOptions();
      ui.effortSelector.updateDisplay();
      ui.permissionToggle.updateDisplay();
      ui.serviceTierToggle.updateDisplay();
    },
  };
}

/** Composer operations over a tab's own input and toolbar controls. */
export function createTabComposerPort(
  inputEl: TabDOMElements['inputEl'],
  ui: Pick<TabUIComponents, 'toolbarMenus' | 'composerDropdown' | 'fileContextManager' | 'projectChip'>,
): TabComposerPort {
  let previousFocus: HTMLElement | null = null;
  const isFocused = () => inputEl.contains(inputEl.ownerDocument.activeElement);
  const writeRange = (start: number, end: number, text: string, focus: boolean): boolean => {
    const normalizedText = text.replace(/\r\n?/g, '\n');
    const currentValue = inputEl.value;
    const nextCaret = start + normalizedText.length;
    if (inputEl.replaceText) {
      inputEl.replaceText(start, end, normalizedText);
    } else {
      inputEl.value = `${currentValue.slice(0, start)}${normalizedText}${currentValue.slice(end)}`;
    }
    inputEl.selectionStart = nextCaret;
    inputEl.selectionEnd = nextCaret;
    const EventConstructor = inputEl.ownerDocument.defaultView?.Event ?? Event;
    inputEl.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    if (focus) inputEl.focus();
    return true;
  };
  return {
    focus: () => inputEl.focus(),
    isFocused,
    isVisible: () => inputEl.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
    toggleFocus: () => {
      if (isFocused()) {
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        else inputEl.focus();
        return;
      }
      previousFocus = inputEl.ownerDocument.activeElement as HTMLElement | null;
      inputEl.focus();
    },
    appendText: (text) => {
      if (!text) return false;
      const currentValue = inputEl.value;
      const separator = currentValue && !/\s$/.test(currentValue) ? ' ' : '';
      return writeRange(currentValue.length, currentValue.length, `${separator}${text}`, true);
    },
    insertText: (text, options = {}) => {
      const replace = options.replace === true;
      const focus = options.focus === true;
      if (!replace && !text) return false;
      const currentValue = inputEl.value;
      const start = replace ? 0 : (inputEl.selectionStart ?? currentValue.length);
      const end = replace ? currentValue.length : (inputEl.selectionEnd ?? start);
      return writeRange(start, end, text, focus);
    },
    closeOpenMenu: () => ui.toolbarMenus.closeOpenMenu(),
    dismissDropdownFor: (target) => {
      const dropdown = ui.composerDropdown;
      if (!dropdown.containsElement(target as Node) && target !== inputEl) dropdown.hide();
    },
    setHiddenCommands: commands => ui.composerDropdown.setHiddenCommands(commands),
    invalidateSessionMentions: () => ui.fileContextManager.getMentionSource().invalidate(),
    refreshProject: () => ui.projectChip.refresh(),
  };
}

/** Placement over a tab's own composer and transcript nodes; nothing is rebuilt or cloned. */
export function createTabPlacementPort(
  dom: Pick<TabDOMElements, 'contentEl' | 'inputComposerEl' | 'messagesWrapperEl' | 'inputEl'>,
  hosts: Pick<TabPlacementPort, 'setChipHost' | 'setBackgroundTasksPanelHost' | 'setBackgroundTasksPresented' | 'setFullHeightHost'>,
): TabPlacementPort {
  const { contentEl, inputComposerEl: composerEl, messagesWrapperEl: transcriptEl } = dom;
  return {
    placeComposer: (slotEl) => {
      const ownerDocument = composerEl.ownerDocument;
      const hadFocus = ownerDocument ? composerEl.contains(ownerDocument.activeElement) : false;
      slotEl.appendChild(composerEl);
      // Reparenting drops focus; restore it only when the composer already owned it.
      if (hadFocus && !composerEl.contains(ownerDocument.activeElement)) dom.inputEl.focus();
    },
    isComposerPlacedIn: slotEl => composerEl.parentElement === slotEl,
    restoreComposer: () => {
      contentEl.appendChild(composerEl);
    },
    placeTranscript: (hostEl): TabTranscriptPlacement => {
      const anchorEl = transcriptEl.ownerDocument.createComment('claudian-zen-transcript');
      transcriptEl.replaceWith(anchorEl);
      hostEl.appendChild(transcriptEl);
      return {
        isPlacedIn: candidate => transcriptEl.parentElement === candidate,
        restore: () => anchorEl.replaceWith(transcriptEl),
      };
    },
    ...hosts,
  };
}

/** Keeps scroll mutation with the tab's follow owner while zen can relocate its transcript. */
function createTabZenPresentation(
  getState: () => ChatState,
  messagesEl: HTMLElement,
  follow: TranscriptFollow,
): ZenPresentationPort {
  return {
    get state() { return getState(); },
    get window() { return messagesEl.ownerDocument.defaultView; },
    subscribeActivity: listener => getState().subscribeActivity(listener),
    captureScroll: () => follow.capture(),
    restoreScroll: snapshot => follow.restore(snapshot),
  };
}
