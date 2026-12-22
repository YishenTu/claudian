/** Messages between the chat host and a widget's sandboxed runtime. Frame messages are untrusted input. */

export const WIDGET_MESSAGE_TAG = 'claudianWidget';
/** Taller widgets scroll inside their frame instead of growing the transcript further. */
export const WIDGET_MAX_HEIGHT = 2000;
const MAX_ERROR_LENGTH = 300;

export type WidgetFrameMessage =
  | { type: 'ready' }
  | { type: 'rendered' | 'changed' | 'collapse' }
  | { type: 'state'; values: number[] }
  | { type: 'result'; text: string; png?: string }
  | { type: 'height'; value: number }
  | { type: 'error'; message: string };

export interface WidgetContentMessage {
  [WIDGET_MESSAGE_TAG]: 1;
  type: 'content';
  /** Always the whole widget body so far. */
  html: string;
  /** Sources of the libraries the widget declared, run in order before its own scripts; sent with the final body. */
  libraries: string[];
  /** The fence is closed: scripts run. Earlier bodies are previews whose scripts stay inert. */
  final: boolean;
  values?: number[];
}

export function widgetContentMessage(html: string, libraries: string[], final: boolean, values?: number[]): WidgetContentMessage {
  return { [WIDGET_MESSAGE_TAG]: 1, type: 'content', html, libraries, final, ...(values ? { values } : {}) };
}

/** Decodes a message a widget frame posted, or null when it is not a well-formed widget message. */
export function decodeWidgetFrameMessage(data: unknown): WidgetFrameMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message[WIDGET_MESSAGE_TAG] !== 1) return null;
  switch (message.type) {
    case 'ready':
      return { type: 'ready' };
    case 'rendered':
    case 'changed':
    case 'collapse':
      return { type: message.type };
    case 'state': {
      const values = message.values;
      return Array.isArray(values) && values.length <= 128 && values.every((item): item is number => Number.isFinite(item))
        ? { type: 'state', values } : null;
    }
    case 'result': {
      if (typeof message.text !== 'string') return null;
      // Only a bounded PNG data URL can become a Markdown image after the reader reviews it.
      const image = message.png;
      const png = typeof image === 'string' && image.length <= 1024 * 1024
        && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(image) ? image : undefined;
      return { type: 'result', text: message.text.trim().slice(0, 8192), png };
    }
    case 'height': {
      const value = message.value;
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      return { type: 'height', value: Math.min(Math.max(Math.ceil(value), 0), WIDGET_MAX_HEIGHT) };
    }
    case 'error':
      return typeof message.message === 'string'
        ? { type: 'error', message: message.message.slice(0, MAX_ERROR_LENGTH) }
        : null;
    default:
      return null;
  }
}
