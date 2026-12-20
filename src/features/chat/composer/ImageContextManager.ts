import { type Keymap, Notice } from 'obsidian';
import * as path from 'path';

import { normalizeImageMediaType } from '@/core/execution/imageAttachment';
import type { ImageAttachment, ImageMediaType } from '@/core/types';
import { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';
import { imageAttachmentPreview, ImagePreviewModal } from '@/shared/modals/ImagePreviewModal';

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

const IMAGE_EXTENSIONS: Record<string, ImageMediaType> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export interface ImageContextCallbacks {
  onUserImagesChanged?: () => void;
}

export class ImageContextManager {
  private callbacks: ImageContextCallbacks;
  private containerEl: HTMLElement;
  private contextTray: ComposerContextTray;
  private ownedContextTray: ComposerContextTray | null = null;
  private inputEl: ComposerInputElement;
  // Drag and paste handlers stay mounted across provider and draft changes.
  private dropZone: { element: HTMLElement; overlay: HTMLElement } | null = null;
  private readonly imagePreviewModal = new ImagePreviewModal();
  private draft:
    | { phase: 'enabled' | 'disabled'; images: Map<string, ImageAttachment> }
    | { phase: 'destroyed' } = { phase: 'enabled', images: new Map() };
  private readonly dragEnterHandler = (event: DragEvent): void => this.handleDragEnter(event);
  private readonly dragOverHandler = (event: DragEvent): void => this.handleDragOver(event);
  private readonly dragLeaveHandler = (event: DragEvent): void => this.handleDragLeave(event);
  private readonly dropHandler = (event: DragEvent): void => {
    void this.handleDrop(event);
  };
  private readonly pasteHandler = (event: ClipboardEvent): void => {
    void this.#handlePaste(event);
  };

  constructor(
    private readonly keymap: Keymap,
    containerEl: HTMLElement,
    inputEl: ComposerInputElement,
    callbacks: ImageContextCallbacks,
    previewContainerEl?: HTMLElement,
    contextTray?: ComposerContextTray,
  ) {
    this.containerEl = containerEl;
    this.inputEl = inputEl;
    this.callbacks = callbacks;
    const ownedTrayContainer = contextTray
      ? null
      : (previewContainerEl ?? containerEl).createDiv({ cls: 'claudian-context-row' });
    this.contextTray = contextTray ?? new ComposerContextTray(ownedTrayContainer!);
    if (!contextTray) {
      this.ownedContextTray = this.contextTray;
    }

    try {
      this.#setupDragAndDrop();
      this.#setupPasteHandler();
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.draft.phase === 'destroyed') return;
    if (enabled) {
      this.draft.phase = 'enabled';
    } else {
      this.draft = { phase: 'disabled', images: new Map() };
      this.updateImagePreview();
    }
  }

  getAttachedImages(): ImageAttachment[] {
    return this.draft.phase === 'destroyed' ? [] : Array.from(this.draft.images.values());
  }

  clearImages(): void {
    this.setImages([]);
  }

  /** Replacing a draft invalidates both pending reads and the unread remainder of their batches. */
  setImages(images: ImageAttachment[]): void {
    if (this.draft.phase === 'destroyed') return;
    this.draft = { phase: this.draft.phase, images: new Map(images.map(image => [image.id, image])) };
    this.updateImagePreview();
  }

  destroy(): void {
    if (this.draft.phase === 'destroyed') return;
    this.draft = { phase: 'destroyed' };
    this.inputEl.removeEventListener('paste', this.pasteHandler, true);
    if (this.dropZone) {
      const { element, overlay } = this.dropZone;
      this.dropZone = null;
      element.removeEventListener('dragenter', this.dragEnterHandler);
      element.removeEventListener('dragover', this.dragOverHandler);
      element.removeEventListener('dragleave', this.dragLeaveHandler);
      element.removeEventListener('drop', this.dropHandler);
      overlay.remove();
    }
    this.imagePreviewModal.close();
    this.contextTray.clearItems('images');
    this.ownedContextTray?.destroy();
    this.ownedContextTray = null;
  }

  #setupDragAndDrop() {
    const inputWrapper = this.containerEl.querySelector('.claudian-input-wrapper') as HTMLElement;
    if (!inputWrapper) return;
    const overlay = inputWrapper.createDiv({ cls: 'claudian-drop-overlay' });
    this.dropZone = { element: inputWrapper, overlay };
    const dropContent = overlay.createDiv({ cls: 'claudian-drop-content' });
    const svg = dropContent.createSvg('svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '32');
    svg.setAttribute('height', '32');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    const pathEl = svg.createSvg('path');
    pathEl.setAttribute('d', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4');
    const polyline = svg.createSvg('polyline');
    polyline.setAttribute('points', '17 8 12 3 7 8');
    const line = svg.createSvg('line');
    line.setAttribute('x1', '12');
    line.setAttribute('y1', '3');
    line.setAttribute('x2', '12');
    line.setAttribute('y2', '15');
    dropContent.createSpan({ text: t('chat.composer.dropImage') });

    inputWrapper.addEventListener('dragenter', this.dragEnterHandler);
    inputWrapper.addEventListener('dragover', this.dragOverHandler);
    inputWrapper.addEventListener('dragleave', this.dragLeaveHandler);
    inputWrapper.addEventListener('drop', this.dropHandler);
  }

  private handleDragEnter(e: DragEvent) {
    if (this.draft.phase === 'destroyed') return;
    e.preventDefault();
    e.stopPropagation();

    if (e.dataTransfer?.types.includes('Files')) {
      this.dropZone?.overlay.addClass('visible');
    }
  }

  private handleDragOver(e: DragEvent) {
    if (this.draft.phase === 'destroyed') return;
    e.preventDefault();
    e.stopPropagation();
  }

  private handleDragLeave(e: DragEvent) {
    if (this.draft.phase === 'destroyed') return;
    e.preventDefault();
    e.stopPropagation();

    const inputWrapper = this.containerEl.querySelector('.claudian-input-wrapper');
    if (!inputWrapper) {
      this.dropZone?.overlay.removeClass('visible');
      return;
    }

    const rect = inputWrapper.getBoundingClientRect();
    if (
      e.clientX <= rect.left ||
      e.clientX >= rect.right ||
      e.clientY <= rect.top ||
      e.clientY >= rect.bottom
    ) {
      this.dropZone?.overlay.removeClass('visible');
    }
  }

  private async handleDrop(e: DragEvent) {
    if (this.draft.phase === 'destroyed') return;
    e.preventDefault();
    e.stopPropagation();
    this.dropZone?.overlay.removeClass('visible');

    const files = e.dataTransfer?.files;
    if (!files) return;
    await this.attachBatch(Array.from(files).filter(file => this.isImageFile(file)), 'drop');
  }

  #setupPasteHandler() {
    this.inputEl.addEventListener('paste', this.pasteHandler, true);
  }

  async #handlePaste(e: ClipboardEvent): Promise<void> {
    if (this.draft.phase === 'destroyed') return;
    const items = e.clipboardData?.items;
    if (!items) return;

    // Collect files before the first await: clipboard items are only readable
    // while the paste event is being dispatched.
    const files: File[] = [];
    let hasImage = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        hasImage = true;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!hasImage) return;
    e.preventDefault();
    await this.attachBatch(files, 'paste');
  }

  private async attachBatch(files: File[], source: 'paste' | 'drop'): Promise<void> {
    const draft = this.draft;
    if (!files.length || draft.phase === 'destroyed') return;
    if (draft.phase === 'disabled') {
      new Notice(t('chat.images.unsupportedProvider'));
      return;
    }
    for (const file of files) {
      if (this.draft !== draft) return;
      await this.addImageFromFile(file, source);
    }
  }

  private isImageFile(file: File): boolean {
    return (!file.type || file.type.startsWith('image/')) && this.getMediaType(file.name) !== null;
  }

  private getMediaType(filename: string): ImageMediaType | null {
    const ext = path.extname(filename).toLowerCase();
    return IMAGE_EXTENSIONS[ext] || null;
  }

  private async addImageFromFile(file: File, source: 'paste' | 'drop'): Promise<boolean> {
    const draft = this.draft;
    if (draft.phase === 'destroyed') return false;
    if (draft.phase === 'disabled') {
      new Notice(t('chat.images.unsupportedProvider'));
      return false;
    }

    if (file.size > MAX_IMAGE_SIZE) {
      this.notifyImageError(t('chat.images.tooLarge', { size: this.formatSize(MAX_IMAGE_SIZE) }));
      return false;
    }

    const mediaType = this.getMediaType(file.name) ?? normalizeImageMediaType(file.type);
    if (!mediaType) {
      this.notifyImageError(t('chat.images.unsupportedType'));
      return false;
    }

    try {
      const base64 = await this.fileToBase64(file);
      if (this.draft !== draft) return false;

      const attachment: ImageAttachment = {
        id: this.generateId(),
        name: file.name || `image-${Date.now()}.${mediaType.split('/')[1]}`,
        mediaType,
        data: base64,
        size: file.size,
        source,
      };

      draft.images.set(attachment.id, attachment);
      this.updateImagePreview();
      this.callbacks.onUserImagesChanged?.();
      return true;
    } catch (error) {
      if (this.draft !== draft) return false;
      this.notifyImageError(t('chat.images.attachFailed'), error);
      return false;
    }
  }

  private async fileToBase64(file: File): Promise<string> {
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return buffer.toString('base64');
  }

  // ============================================
  // Private: Image Preview
  // ============================================

  private updateImagePreview() {
    const draft = this.draft;
    if (draft.phase === 'destroyed' || draft.images.size === 0) {
      this.contextTray.clearItems('images');
      return;
    }

    const images = Array.from(draft.images);
    this.contextTray.setItems('images', images.map(([id, image]) => ({
      id,
      label: image.name,
      thumbnail: imageAttachmentPreview(image).src,
      ariaLabel: t('chat.images.attachment', { name: image.name, size: this.formatSize(image.size) }),
      preview: cardEl => this.#renderPreview(cardEl, image),
      onActivate: () => this.showFullImage(image),
      onRemove: () => {
        draft.images.delete(id);
        this.updateImagePreview();
        this.callbacks.onUserImagesChanged?.();
      },
    })));
  }

  #renderPreview(cardEl: HTMLElement, image: ImageAttachment): void {
    cardEl.addClass('claudian-hover-card--image');
    cardEl.createEl('img', { attr: { alt: '', src: imageAttachmentPreview(image).src } });
    // The thumbnail's own name already says this.
    const footerEl = cardEl.createDiv({ cls: 'claudian-hover-card-footer', attr: { 'aria-hidden': 'true' } });
    footerEl.createSpan({ cls: 'claudian-hover-card-title', text: image.name });
    footerEl.createSpan({ cls: 'claudian-hover-card-detail', text: this.formatSize(image.size) });
  }

  private showFullImage(image: ImageAttachment) {
    if (this.draft.phase === 'destroyed') return;

    const ownerDocument = this.containerEl.ownerDocument ?? window.document;
    this.imagePreviewModal.open(ownerDocument, imageAttachmentPreview(image), this.keymap);
  }

  private generateId(): string {
    return `img-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private notifyImageError(message: string, error?: unknown) {
    let userMessage = message;
    if (error instanceof Error) {
      if (error.message.includes('ENOENT') || error.message.includes('no such file')) {
        userMessage = t('chat.images.fileNotFound', { message });
      } else if (error.message.includes('EACCES') || error.message.includes('permission denied')) {
        userMessage = t('chat.images.permissionDenied', { message });
      }
    }
    new Notice(userMessage);
  }
}
