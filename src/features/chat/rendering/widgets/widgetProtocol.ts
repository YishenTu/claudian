/** Messages between the chat host and a widget's sandboxed runtime. Frame messages are untrusted input. */

export const WIDGET_MESSAGE_TAG = 'claudianWidget';
/** Taller widgets scroll inside their frame instead of growing the transcript further. */
export const WIDGET_MAX_HEIGHT = 2000;
export const WIDGET_MAX_STATE_VALUES = 128;
const MAX_ERROR_LENGTH = 300;

export type WidgetFrameMessage =
  | { type: 'ready' }
  | { type: 'rendered' | 'collapse' }
  | { type: 'state'; values: number[] }
  | { type: 'hover'; value: boolean }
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

/** Whether the widget is shown in the expanded view, where charts and cards take the extra room. */
export function widgetExpandedMessage(value: boolean): { [WIDGET_MESSAGE_TAG]: 1; type: 'expanded'; value: boolean } {
  return { [WIDGET_MESSAGE_TAG]: 1, type: 'expanded', value };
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
    case 'collapse':
      return { type: message.type };
    case 'state': {
      const values = message.values;
      return Array.isArray(values) && values.length <= WIDGET_MAX_STATE_VALUES
        && values.every((item): item is number => Number.isFinite(item))
        ? { type: 'state', values } : null;
    }
    case 'hover':
      return typeof message.value === 'boolean' ? { type: 'hover', value: message.value } : null;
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
