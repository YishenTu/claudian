import { trimmedStringOrNull } from '@/utils/plainData';

import type { StreamChunk } from '../../../core/types';
import type { PiRPCRecord, PiRPCTransport } from './PiRPCTransport';

export interface PiExtensionUISelectRequest extends PiRPCRecord {
  id: string;
}

export interface PiExtensionUIConfirmRequest extends PiRPCRecord {
  id: string;
}

export interface PiExtensionUIInputRequest extends PiRPCRecord {
  id: string;
}

export interface PiExtensionUIEditorRequest extends PiRPCRecord {
  id: string;
}

export type PiExtensionUINotifyRequest = PiRPCRecord;

export type PiDialogResult<Answer> = { cancelled: true } | Answer;
export type PiConfirmationResult = PiDialogResult<{ confirmed: boolean }>;
export type PiValueResult = PiDialogResult<{ value: string }>;

export interface PiExtensionUIRenderer {
  confirm(request: PiExtensionUIConfirmRequest, signal: AbortSignal): Promise<PiConfirmationResult>;
  editor(request: PiExtensionUIEditorRequest, signal: AbortSignal): Promise<PiValueResult>;
  input(request: PiExtensionUIInputRequest, signal: AbortSignal): Promise<PiValueResult>;
  notify(request: PiExtensionUINotifyRequest): void;
  select(request: PiExtensionUISelectRequest, signal: AbortSignal): Promise<PiValueResult>;
}

export class PiExtensionUIBridge {
  private readonly pending = new Map<string, () => void>();

  constructor(
    private readonly transport: Pick<PiRPCTransport, 'send'>,
    private readonly renderer: PiExtensionUIRenderer | null,
    private readonly emit?: (chunk: StreamChunk) => void,
    private readonly admitDialog: (request: PiRPCRecord) => boolean = () => true,
  ) {}

  handleRequest(request: PiRPCRecord): boolean {
    if (request.type !== 'extension_ui_request') {
      return false;
    }

    const method = trimmedStringOrNull(request.method) ?? trimmedStringOrNull(request.action) ?? trimmedStringOrNull(request.uiType);
    switch (method) {
      case 'select':
        this.#handleDialog(request, (renderer, signal) =>
          renderer.select(requireDialogRequest(request), signal));
        return true;
      case 'confirm':
        this.#handleDialog(request, (renderer, signal) =>
          renderer.confirm(requireDialogRequest(request), signal));
        return true;
      case 'input':
        this.#handleDialog(request, (renderer, signal) =>
          renderer.input(requireDialogRequest(request), signal));
        return true;
      case 'editor':
        this.#handleDialog(request, (renderer, signal) =>
          renderer.editor(requireDialogRequest(request), signal));
        return true;
      case 'notify':
        this.renderer?.notify(request);
        this.emit?.({
          type: 'notice',
          content: trimmedStringOrNull(request.message) ?? trimmedStringOrNull(request.title) ?? 'Pi extension notification.',
          level: request.notifyType === 'warning' || request.notifyType === 'error' ? 'warning' : 'info',
        });
        return true;
      // Fire-and-forget presentation requests Claudian does not render; they need no response.
      case 'setStatus':
      case 'set_status':
      case 'setWidget':
      case 'set_widget':
      case 'setTitle':
      case 'set_title':
      case 'setEditorText':
      case 'set_editor_text':
        return true;
      default:
        this.#sendCancellation(request);
        return true;
    }
  }

  cleanup(): void {
    for (const cancel of this.pending.values()) cancel();
  }

  #handleDialog(
    request: PiRPCRecord,
    render: (
      renderer: PiExtensionUIRenderer,
      signal: AbortSignal,
    ) => Promise<PiConfirmationResult | PiValueResult>,
  ): void {
    const id = trimmedStringOrNull(request.id);
    if (!id || !this.renderer || !this.admitDialog(request)) {
      this.#sendCancellation(request);
      return;
    }

    const controller = new AbortController();
    const release = (): boolean => {
      if (this.pending.get(id) !== cancel) return false;
      this.pending.delete(id);
      if (timer !== null) window.clearTimeout(timer);
      return true;
    };
    const cancel = () => {
      if (!release()) return;
      controller.abort();
      this.#sendResponse(id, { cancelled: true });
    };
    // Pi chooses its default on timeout and expects no reply from the renderer.
    const timer = typeof request.timeout === 'number' && request.timeout > 0
      ? window.setTimeout(() => { if (release()) controller.abort(); }, request.timeout)
      : null;
    this.pending.set(id, cancel);
    render(this.renderer, controller.signal)
      .then(response => {
        if (release()) this.#sendResponse(id, response);
      })
      .catch(cancel);
  }

  #sendCancellation(request: PiRPCRecord): void {
    const id = trimmedStringOrNull(request.id);
    if (id) {
      this.#sendResponse(id, { cancelled: true });
    }
  }

  #sendResponse(id: string, response: Record<string, unknown>): void {
    this.transport.send({
      id,
      type: 'extension_ui_response',
      ...response,
    });
  }
}

function requireDialogRequest<T extends PiRPCRecord & { id: string }>(request: PiRPCRecord): T {
  return request as T;
}
