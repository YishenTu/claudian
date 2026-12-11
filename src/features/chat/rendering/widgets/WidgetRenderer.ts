import { loadWidgetLibrary, widgetLibraryNames } from 'claudian:widget-libraries';
import type { Component } from 'obsidian';
import { setIcon } from 'obsidian';

import type { DisplayOnlyCodeFence, RestoredCodeFence } from '@/features/chat/rendering/markdown/DisplayOnlyCodeFences';
import { buildWidgetShell, WIDGET_FRAME_SANDBOX } from '@/features/chat/rendering/widgets/widgetDocument';
import { decodeWidgetFrameMessage, widgetContentMessage } from '@/features/chat/rendering/widgets/widgetProtocol';
import { readWidgetTheme, type WidgetTheme } from '@/features/chat/rendering/widgets/WidgetTheme';
import { t } from '@/i18n/i18n';

/** Fence language for model-written widgets; namespaced so it never matches a user's own code block processor. */
export const WIDGET_FENCE_LANGUAGE = 'claudian-widget';

export function isWidgetFence(fence: DisplayOnlyCodeFence): boolean {
  return fence.originalLanguage.toLowerCase() === WIDGET_FENCE_LANGUAGE;
}


/** Libraries a widget may declare with `libs="…"`: those the build embeds, never fetched. */
export const WIDGET_LIBRARIES: readonly string[] = widgetLibraryNames;

/** An attribute of a widget fence's info string, quoted or bare. */
function widgetAttribute(attributes: string, name: string): string | undefined {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)'|(\\S+))`));
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.trim() || undefined;
}

/** The declared libraries this build embeds, in declaration order; unknown names are ignored. */
function widgetLibraries(attributes: string): string[] {
  const declared = (widgetAttribute(attributes, 'libs') ?? '').split(',').map(name => name.trim().toLowerCase());
  return WIDGET_LIBRARIES.filter(name => declared.includes(name));
}

/**
 * Replaces each closed widget fence with its sandboxed widget, keeping the code block as its source view.
 * Every widget's message listener belongs to `scope`, so releasing the render stops it.
 */
export function renderWidgets(restored: readonly RestoredCodeFence[], scope: Component, themeSource: HTMLElement): void {
  const widgets = restored.filter(({ fence }) => fence.closed && isWidgetFence(fence));
  if (widgets.length === 0) return;
  const theme = readWidgetTheme(themeSource);
  for (const { fence, code } of widgets) {
    const wrapper = code.closest<HTMLElement>('.claudian-code-wrapper');
    if (!wrapper) continue;
    mountWidget(wrapper, {
      body: code.textContent ?? '',
      title: widgetAttribute(fence.attributes, 'title') ?? t('chat.widget.frameTitle'),
      libraries: widgetLibraries(fence.attributes),
      theme,
    }, scope);
  }
}

function mountWidget(
  wrapper: HTMLElement,
  { body, title, libraries, theme }: { body: string; title: string; libraries: string[]; theme: WidgetTheme },
  scope: Component,
): void {
  const ownerWindow = wrapper.ownerDocument.defaultView;
  if (!ownerWindow) return;
  const widget = (wrapper.ownerDocument.win as Window & { createDiv: typeof createDiv }).createDiv({ cls: 'claudian-widget' });
  wrapper.before(widget);

  const toggle = widget.createEl('button', {
    cls: 'claudian-widget-toggle',
    attr: { type: 'button', 'aria-label': t('chat.widget.showSource'), 'aria-pressed': 'false' },
  });
  setIcon(toggle, 'code-2');
  // The element's scheme is fixed with its documents', so a later theme switch cannot make them differ.
  const frame = widget.createEl('iframe', {
    cls: ['claudian-widget-frame', `claudian-widget-frame--${theme.colorScheme}`],
    attr: { sandbox: WIDGET_FRAME_SANDBOX, title },
  });
  frame.srcdoc = buildWidgetShell({ title, theme });
  const notice = widget.createDiv({ cls: 'claudian-widget-error' });
  notice.hidden = true;
  const source = widget.createDiv({ cls: 'claudian-widget-source' });
  source.hidden = true;
  source.appendChild(wrapper);

  toggle.addEventListener('click', () => {
    const showSource = source.hidden;
    source.hidden = !showSource;
    frame.hidden = showSource;
    toggle.setAttribute('aria-pressed', String(showSource));
  });

  scope.registerDomEvent(ownerWindow, 'message', event => {
    // Only the outer frame speaks for the widget; its origin is opaque, so identity is the window itself.
    const frameWindow = frame.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;
    const message = decodeWidgetFrameMessage(event.data);
    switch (message?.type) {
      case 'ready':
        // A frame reloads when the transcript moves it; each fresh runtime gets the body again.
        // Library sources decompress on first use and are cached for every later widget.
        frameWindow.postMessage(widgetContentMessage(body, libraries.map(loadWidgetLibrary)), '*');
        notice.hidden = true;
        break;
      case 'height':
        frame.setCssProps({ '--claudian-widget-height': `${message.value}px` });
        break;
      case 'error':
        notice.setText(t('chat.widget.scriptError', { message: message.message }));
        notice.hidden = false;
        break;
    }
  });
}
