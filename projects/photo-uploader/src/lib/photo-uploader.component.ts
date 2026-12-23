import {
  Component,
  ContentChild,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  NgZone,
  OnDestroy,
  Optional,
  Output,
  Self,
  TemplateRef,
  ViewChild
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ControlValueAccessor, NgControl } from '@angular/forms';
import { COMPRESSION_WORKER_SOURCE } from './compression.worker';
import { encodePng } from './png-encoder';

/**
 * Context of a custom `#placeholder` template projected into the empty drop zone.
 */
export interface PhotoUploaderPlaceholderContext {
  /** Value of the `placeholder` input, in case the custom template wants to reuse it. */
  placeholder: string;
}

/**
 * Context of a custom `#thumbActions` template rendered on every thumbnail.
 *
 * ```html
 * <ng-template #thumbActions let-file let-index="index" let-total="total"
 *              let-disabled="disabled" let-remove="remove" let-crop="crop">
 *   <button type="button" (click)="remove()">Delete</button>
 * </ng-template>
 * ```
 */
export interface PhotoUploaderThumbActionsContext {
  /** The `File` behind this thumbnail (default alias: `let-file`). */
  $implicit: File;
  /** Zero-based position of the photo (alias: `let-index="index"`). */
  index: number;
  /** Total number of photos (alias: `let-total="total"`). */
  total: number;
  /** Whether the control is currently disabled (alias: `let-disabled="disabled"`). */
  disabled: boolean;
  /** Removes this photo — same behaviour as the built-in remove button (alias: `let-remove="remove"`). */
  remove: () => void;
  /** Opens the crop dialog for this photo (alias: `let-crop="crop"`). */
  crop: () => void;
}

/**
 * Per-image metadata exposed through the `metadata` getter and the granular
 * output events (`photoAdded`, `photoRemoved`, `reordered`, `ready`).
 */
export interface PhotoMeta {
  /** Final file stored by the uploader (after HEIC conversion, compression and/or cropping). */
  file: File;
  /** File exactly as the user selected, dropped, pasted or captured it. */
  original: File;
  /** Final dimensions of `file`, or `null` until they have been read (or if reading failed). */
  dimension: { width: number; height: number } | null;
  /** `file.size / original.size` — e.g. `0.05` means the photo is now 5% of its original size. */
  compressionRatio: number | null;
  /** Set when the photo could not be processed — the original file is kept in that case. */
  error?: string;
}

@Component({
  selector: 'photo-uploader',
  standalone: true,
  imports: [NgTemplateOutlet],
  templateUrl: './photo-uploader.component.html',
  styleUrl: './photo-uploader.component.scss'
})
export class PhotoUploaderComponent implements ControlValueAccessor, OnDestroy {
  @Input() multiple = true;
  @Input() accept = 'image/*';
  @Input() maxFiles?: number;

  @Input() maxWidth?: number;
  @Input() maxHeight?: number;
  /** Default quality for JPEG/WebP output (0–1); overridden per format by `jpgQuality`. */
  @Input() quality = 0.9;
  /** Quality for JPEG/WebP output (0–1). Takes effect while compression runs (`maxWidth`/`maxHeight`). */
  @Input() jpgQuality?: number;
  /**
   * PNG compression effort (0–9): 0 = stored (no compression), 1–8 = fixed row
   * filter, 9 = adaptive (best). When set, PNGs are re-encoded by the built-in
   * encoder even within the size limits, on the main thread.
   */
  @Input() pngCompression?: number;
  /** Maximum number of images compressed simultaneously (values below 1 are treated as 1). */
  @Input() compressionConcurrency = 3;
  /** Run the heavy re-encoding in a Web Worker (falls back to the main thread when unavailable). */
  @Input() enableWorker = true;

  // ---------- Outputs (eventos granulares) ----------

  /** Emitted after a batch of photos is added, with the metadata of each new photo. */
  @Output() photoAdded = new EventEmitter<PhotoMeta[]>();
  /** Emitted whenever a photo leaves the list (remove button, `clearPhotos()` or `maxFiles` eviction). */
  @Output() photoRemoved = new EventEmitter<PhotoMeta>();
  /** Emitted after a photo is moved, with its origin and destination indexes. */
  @Output() reordered = new EventEmitter<{ from: number; to: number }>();
  /** Emitted when every current photo has complete metadata (dimensions already read). */
  @Output() ready = new EventEmitter<PhotoMeta[]>();
  /** Emitted after `cancelProcessing()`, with the original files that were discarded. */
  @Output() cancelled = new EventEmitter<File[]>();

  @Input() height = '200px';
  @Input() thumbnailSize = 100;
  @Input() gap = 10;
  @Input() rounded = 10;
  @Input() placeholder = 'Click o arrastra para cargar fotos';
  @Input() showBadges = true;
  @Input() enableCropping = false;
  @Input() cropAspect: 'free' | '1:1' | '4:3' | '3:4' | '16:9' | '9:16' = 'free';

  @ViewChild('video') videoElement?: ElementRef<HTMLVideoElement>;
  @ViewChild('thumbnailsEl') thumbnailsEl?: ElementRef<HTMLDivElement>;
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;
  @ViewChild('uploadContainer') uploadContainer?: ElementRef<HTMLDivElement>;
  @ViewChild('cameraToggle') cameraToggle?: ElementRef<HTMLButtonElement>;
  @ViewChild('captureButton') captureButton?: ElementRef<HTMLButtonElement>;
  @ViewChild('cropStage') cropStageEl?: ElementRef<HTMLDivElement>;
  @ViewChild('cropImg') cropImgEl?: ElementRef<HTMLImageElement>;

  /** Custom empty-state content (`<ng-template #placeholder>`). */
  @ContentChild('placeholder', { descendants: true })
  placeholderTemplate?: TemplateRef<PhotoUploaderPlaceholderContext>;

  /** Custom per-thumbnail actions (`<ng-template #thumbActions>`). */
  @ContentChild('thumbActions', { descendants: true })
  thumbActionsTemplate?: TemplateRef<PhotoUploaderThumbActionsContext>;

  thumbnails: string[] = [];
  thumbMeta: ({ width: number; height: number } | null)[] = [];
  selectedPhotos: File[] = [];

  isDragging = false;
  isDisabled = false;
  isCameraOpen = false;
  videoStream?: MediaStream;
  dragIndex: number | null = null;

  get isTouchDevice(): boolean {
    return typeof window !== 'undefined' && ('ontouchstart' in window || matchMedia('(pointer: coarse)').matches);
  }

  isTouchDragging = false;
  touchDragIndex: number | null = null;
  touchInsertIndex = -1;
  touchDragX = 0;
  touchDragY = 0;
  touchDragSize = 0;
  private touchTimer: ReturnType<typeof setTimeout> | undefined;
  private touchStartX = 0;
  private touchStartY = 0;

  private static instanceCounter = 0;
  readonly hintId = `ngx-photo-uploader-hint-${++PhotoUploaderComponent.instanceCounter}`;
  readonly cropTitleId = `ngx-photo-uploader-crop-title-${PhotoUploaderComponent.instanceCounter}`;
  readonly cropHintId = `ngx-photo-uploader-crop-hint-${PhotoUploaderComponent.instanceCounter}`;
  announcement = '';
  private destroyed = false;

  /** Per-image metadata, aligned index-by-index with `selectedPhotos`. */
  private photoMeta: PhotoMeta[] = [];
  /** Outstanding thumbnail-dimension reads; `ready` fires when it reaches 0. */
  private dimsPending = 0;
  /** Controllers of the batches currently being processed (HEIC conversion or compression). */
  private activeBatches = new Set<AbortController>();
  /** Indexes of the thumbnails currently being retried. */
  private retryingIndices = new Set<number>();

  /** Whether a batch is currently being processed (HEIC conversion or compression). */
  get isProcessing(): boolean {
    return this.activeBatches.size > 0;
  }

  private compressionWorker?: Worker;
  private workerBlobUrl?: string;
  private workerBroken = false;
  private workerMsgId = 0;
  private workerPending = new Map<
    number,
    { file: File; resolve: (f: File) => void; reject: (e: unknown) => void }
  >();

  onChange: (value: File[]) => void = () => {};
  onTouched: () => void = () => {};

  constructor(
    private ngZone: NgZone,
    @Optional() @Self() public ngControl?: NgControl
  ) {
    if (this.ngControl) {
      this.ngControl.valueAccessor = this;
    }
  }

  // ---------- ControlValueAccessor ----------

  writeValue(files: File[] | null): void {
    this.clearThumbnails();
    this.photoMeta = [];
    this.selectedPhotos = files ?? [];

    this.selectedPhotos.forEach((file, index) => {
      this.thumbnails.push(URL.createObjectURL(file));
      this.thumbMeta.push(null);
      // Value written from outside: there is no separate "original" to track,
      // so the file itself is its own original (ratio 1, no events emitted).
      this.photoMeta.push({
        file,
        original: file,
        dimension: null,
        compressionRatio: file.size > 0 ? 1 : null
      });
      this.queueDimsLoad(index);
    });
  }

  registerOnChange(fn: (value: File[]) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.isDisabled = isDisabled;
  }

  // ---------- Accesibilidad (WCAG 2.2) ----------

  ngOnDestroy(): void {
    this.destroyed = true;
    this.terminateWorker();
    this.clearTouchTimer();
    this.thumbnails.forEach((url) => URL.revokeObjectURL(url));
    this.closeCamera();
  }

  openFilePicker(): void {
    if (this.isDisabled) {
      return;
    }
    this.fileInput?.nativeElement.click();
  }

  onUploadKeydown(event: KeyboardEvent): void {
    if (this.isDisabled) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      this.openFilePicker();
    }
  }

  onThumbnailKeydown(event: KeyboardEvent, index: number): void {
    if (this.isDisabled || event.target !== event.currentTarget) {
      // Keys pressed inside interactive content (built-in buttons or projected
      // `#thumbActions`) belong to that element, not to the reorder handler.
      return;
    }
    let to = -1;
    if (event.key === 'ArrowLeft') {
      to = index - 1;
    } else if (event.key === 'ArrowRight') {
      to = index + 1;
    } else if (event.key === 'Home') {
      to = 0;
    } else if (event.key === 'End') {
      to = this.thumbnails.length - 1;
    } else {
      return;
    }
    if (to < 0 || to >= this.thumbnails.length || to === index) {
      return;
    }
    event.preventDefault();
    this.applyMove(index, to);
    this.announce(`Foto movida a la posición ${to + 1} de ${this.thumbnails.length}`);
    setTimeout(() => this.focusThumbnail(to));
  }

  private announce(text: string): void {
    this.announcement = '';
    setTimeout(() => {
      if (!this.destroyed) {
        this.announcement = text;
      }
    });
  }

  private focusThumbnail(index: number): void {
    if (this.destroyed) {
      return;
    }
    const thumbs = this.thumbnailsEl?.nativeElement?.querySelectorAll<HTMLElement>('.thumbnail');
    const target = thumbs?.[index];
    if (target) {
      target.focus();
    } else {
      this.uploadContainer?.nativeElement.focus();
    }
  }

  // ---------- Badges de miniatura ----------

  badgeText(index: number): string | null {
    if (!this.showBadges) {
      return null;
    }
    const meta = this.thumbMeta[index];
    const file = this.selectedPhotos[index];
    if (!meta || !file) {
      return null;
    }
    return `${meta.width}\u00d7${meta.height} \u00b7 ${this.formatSize(file.size)}`;
  }

  thumbLabel(index: number): string {
    const meta = this.thumbMeta[index];
    const file = this.selectedPhotos[index];
    let label = `Foto ${index + 1} de ${this.thumbnails.length}`;
    if (meta && file) {
      label += `, ${meta.width}\u00d7${meta.height}, ${this.formatSize(file.size)}`;
    }
    return label + '. Usa las flechas para reordenar';
  }

  formatSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // ---------- Metadata por imagen ----------

  /**
   * Per-image metadata aligned with `selectedPhotos` (same order and length).
   * Returns a snapshot, so mutating it never affects the component; subscribe
   * to `photoAdded` / `ready` to be notified of changes.
   */
  get metadata(): PhotoMeta[] {
    return this.photoMeta.map((meta) => this.snapshotMeta(meta));
  }

  private snapshotMeta(meta: PhotoMeta): PhotoMeta {
    return {
      ...meta,
      dimension: meta.dimension ? { ...meta.dimension } : null
    };
  }

  private emitReady(): void {
    if (!this.destroyed) {
      this.ready.emit(this.metadata);
    }
  }

  // ---------- Content projection (ng-template) ----------

  /** Context passed to a custom `#placeholder` template. */
  get placeholderCtx(): PhotoUploaderPlaceholderContext {
    return { placeholder: this.placeholder };
  }

  /** Context passed to a custom `#thumbActions` template for the thumbnail at `index`. */
  thumbActionContext(index: number): PhotoUploaderThumbActionsContext {
    return {
      $implicit: this.selectedPhotos[index],
      index,
      total: this.thumbnails.length,
      disabled: this.isDisabled,
      remove: () => this.removePhoto(index),
      crop: () => this.openCrop(index)
    };
  }

  private queueDimsLoad(index: number): void {
    const url = this.thumbnails[index];
    if (!url) {
      return;
    }
    this.dimsPending++;
    this.readImageDims(url).then((dims) => {
      this.ngZone.run(() => {
        if (dims && this.thumbnails[index] === url) {
          this.thumbMeta[index] = dims;
          const meta = this.photoMeta[index];
          if (meta) {
            meta.dimension = dims;
          }
        }
        this.dimsPending--;
        if (this.dimsPending === 0) {
          this.emitReady();
        }
      });
    });
  }

  private readImageDims(url: string): Promise<{ width: number; height: number } | null> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  // ---------- Recorte de imágenes ----------

  private static readonly cropStageDefaultW = 480;
  private static readonly cropStageDefaultH = 320;

  cropOpen = false;
  cropIndex = -1;
  cropUrl = '';
  cropLoading = false;
  cropZoom = 1;
  cropOffsetX = 0;
  cropOffsetY = 0;
  cropNaturalW = 0;
  cropNaturalH = 0;
  cropFrameX = 0;
  cropFrameY = 0;
  cropFrameW = 0;
  cropFrameH = 0;
  cropPanning = false;
  private cropPanStartX = 0;
  private cropPanStartY = 0;
  private cropPanStartOffsetX = 0;
  private cropPanStartOffsetY = 0;

  get cropBaseScale(): number {
    if (!this.cropNaturalW || !this.cropNaturalH || !this.cropFrameW || !this.cropFrameH) {
      return 1;
    }
    return Math.max(this.cropFrameW / this.cropNaturalW, this.cropFrameH / this.cropNaturalH);
  }

  get cropDisplayScale(): number {
    return this.cropBaseScale * this.cropZoom;
  }

  get cropDisplayW(): number {
    return this.cropNaturalW * this.cropDisplayScale;
  }

  get cropDisplayH(): number {
    return this.cropNaturalH * this.cropDisplayScale;
  }

  openCrop(index: number): void {
    if (this.isDisabled || !this.enableCropping || this.cropOpen) {
      return;
    }
    const url = this.thumbnails[index];
    if (!url) {
      return;
    }
    this.cropIndex = index;
    this.cropUrl = url;
    this.cropOpen = true;
    this.cropLoading = true;
    this.cropZoom = 1;
    this.cropOffsetX = 0;
    this.cropOffsetY = 0;
    this.cropNaturalW = 0;
    this.cropNaturalH = 0;
    this.cropFrameX = 0;
    this.cropFrameY = 0;
    this.cropFrameW = 0;
    this.cropFrameH = 0;
    setTimeout(() => {
      if (!this.destroyed) {
        this.cropStageEl?.nativeElement.focus();
      }
    });
  }

  closeCrop(): void {
    if (!this.cropOpen) {
      return;
    }
    const index = this.cropIndex;
    this.cropOpen = false;
    this.cropIndex = -1;
    this.cropUrl = '';
    this.cropLoading = false;
    this.cropZoom = 1;
    this.cropOffsetX = 0;
    this.cropOffsetY = 0;
    this.cropNaturalW = 0;
    this.cropNaturalH = 0;
    this.cropFrameX = 0;
    this.cropFrameY = 0;
    this.cropFrameW = 0;
    this.cropFrameH = 0;
    this.cropPanning = false;
    setTimeout(() => {
      if (this.destroyed) {
        return;
      }
      const thumb = this.thumbnailsEl?.nativeElement.children[index] as HTMLElement | undefined;
      const cropButton = thumb?.querySelector<HTMLButtonElement>('.crop');
      if (cropButton && !cropButton.disabled) {
        cropButton.focus();
      } else {
        this.uploadContainer?.nativeElement.focus();
      }
    });
  }

  @HostListener('document:keydown.escape')
  onDocumentEscape(): void {
    if (this.cropOpen) {
      this.closeCrop();
    }
  }

  onCropImageLoad(event: Event): void {
    if (!this.cropOpen) {
      return;
    }
    const img = event.target as HTMLImageElement;
    const naturalW = img.naturalWidth;
    const naturalH = img.naturalHeight;
    if (!naturalW || !naturalH) {
      this.onCropImageError();
      return;
    }
    const rect = this.cropStageEl?.nativeElement.getBoundingClientRect();
    const stageW = Math.round(rect?.width || 0) || PhotoUploaderComponent.cropStageDefaultW;
    const stageH = Math.round(rect?.height || 0) || PhotoUploaderComponent.cropStageDefaultH;
    this.cropNaturalW = naturalW;
    this.cropNaturalH = naturalH;
    const ratio = this.cropAspectRatio();
    if (!ratio) {
      this.cropFrameX = 0;
      this.cropFrameY = 0;
      this.cropFrameW = stageW;
      this.cropFrameH = stageH;
    } else {
      const scale = Math.min(stageW / ratio.w, stageH / ratio.h);
      this.cropFrameW = Math.round(ratio.w * scale);
      this.cropFrameH = Math.round(ratio.h * scale);
      this.cropFrameX = Math.round((stageW - this.cropFrameW) / 2);
      this.cropFrameY = Math.round((stageH - this.cropFrameH) / 2);
    }
    this.cropZoom = 1;
    this.cropOffsetX = (this.cropFrameW - this.cropDisplayW) / 2;
    this.cropOffsetY = (this.cropFrameH - this.cropDisplayH) / 2;
    this.clampCropOffset();
    this.cropLoading = false;
  }

  onCropImageError(): void {
    if (!this.cropOpen) {
      return;
    }
    this.announce('No se pudo recortar la foto');
    this.closeCrop();
  }

  private cropAspectRatio(): { w: number; h: number } | null {
    switch (this.cropAspect) {
      case '1:1':
        return { w: 1, h: 1 };
      case '4:3':
        return { w: 4, h: 3 };
      case '3:4':
        return { w: 3, h: 4 };
      case '16:9':
        return { w: 16, h: 9 };
      case '9:16':
        return { w: 9, h: 16 };
      default:
        return null;
    }
  }

  private clampCropOffset(): void {
    if (!this.cropDisplayW || !this.cropDisplayH) {
      this.cropOffsetX = 0;
      this.cropOffsetY = 0;
      return;
    }
    this.cropOffsetX = Math.min(
      Math.max(this.cropOffsetX, this.cropFrameW - this.cropDisplayW),
      0
    );
    this.cropOffsetY = Math.min(
      Math.max(this.cropOffsetY, this.cropFrameH - this.cropDisplayH),
      0
    );
  }

  setCropZoom(zoom: number): void {
    this.cropZoom = Math.min(Math.max(zoom, 1), 4);
    this.clampCropOffset();
  }

  setCropZoomFromEvent(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.setCropZoom(Number.isFinite(value) ? value : 1);
  }

  onCropKeydown(event: KeyboardEvent): void {
    if (!this.cropOpen || this.cropLoading) {
      return;
    }
    const step = event.shiftKey ? 1 : 16;
    let dx = 0;
    let dy = 0;
    switch (event.key) {
      case 'ArrowLeft':
        dx = -step;
        break;
      case 'ArrowRight':
        dx = step;
        break;
      case 'ArrowUp':
        dy = -step;
        break;
      case 'ArrowDown':
        dy = step;
        break;
      case '+':
      case '=':
        event.preventDefault();
        this.setCropZoom(this.cropZoom + 0.1);
        return;
      case '-':
      case '_':
        event.preventDefault();
        this.setCropZoom(this.cropZoom - 0.1);
        return;
      default:
        return;
    }
    event.preventDefault();
    this.cropOffsetX += dx;
    this.cropOffsetY += dy;
    this.clampCropOffset();
  }

  onCropPointerDown(event: PointerEvent): void {
    if (!this.cropOpen || this.cropLoading) {
      return;
    }
    this.cropPanning = true;
    this.cropPanStartX = event.clientX;
    this.cropPanStartY = event.clientY;
    this.cropPanStartOffsetX = this.cropOffsetX;
    this.cropPanStartOffsetY = this.cropOffsetY;
    const stage = this.cropStageEl?.nativeElement;
    if (
      stage &&
      typeof event.pointerId === 'number' &&
      typeof stage.setPointerCapture === 'function'
    ) {
      try {
        stage.setPointerCapture(event.pointerId);
      } catch {
      }
    }
  }

  onCropPointerMove(event: PointerEvent): void {
    if (!this.cropPanning) {
      return;
    }
    this.cropOffsetX = this.cropPanStartOffsetX + (event.clientX - this.cropPanStartX);
    this.cropOffsetY = this.cropPanStartOffsetY + (event.clientY - this.cropPanStartY);
    this.clampCropOffset();
  }

  onCropPointerUp(): void {
    this.cropPanning = false;
  }

  applyCrop(): void {
    if (!this.cropOpen || this.cropLoading || this.cropIndex < 0) {
      return;
    }
    const img = this.cropImgEl?.nativeElement;
    const index = this.cropIndex;
    const file = this.selectedPhotos[index];
    const scale = this.cropDisplayScale;
    if (!img || !file || !img.naturalWidth || !this.cropFrameW || !this.cropFrameH || !scale) {
      return;
    }
    const sx = -this.cropOffsetX / scale;
    const sy = -this.cropOffsetY / scale;
    const sw = this.cropFrameW / scale;
    const sh = this.cropFrameH / scale;
    const outW = Math.max(1, Math.round(sw));
    const outH = Math.max(1, Math.round(sh));
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
    const mime = /^image\/(jpeg|png|webp)$/.test(file.type) ? file.type : 'image/jpeg';
    this.cropLoading = true;
    void this.encodeCanvas(canvas, mime)
      .catch(() => null)
      .then((blob) => {
        this.ngZone.run(() => {
          if (this.destroyed) {
            return;
          }
          this.cropLoading = false;
          if (!blob) {
            this.announce('No se pudo recortar la foto');
            return;
          }
          const cropped = new File([blob], file.name, { type: mime });
          const oldUrl = this.thumbnails[index];
          this.closeCrop();
          if (oldUrl) {
            URL.revokeObjectURL(oldUrl);
          }
          this.thumbnails[index] = URL.createObjectURL(cropped);
          this.thumbMeta[index] = null;
          this.selectedPhotos[index] = cropped;
          const meta = this.photoMeta[index];
          if (meta) {
            meta.file = cropped;
            meta.dimension = null;
            meta.compressionRatio =
              meta.original.size > 0 ? cropped.size / meta.original.size : null;
          }
          this.notifyForm();
          this.queueDimsLoad(index);
          this.announce('Foto recortada');
        });
      });
  }

  // ---------- Selección de archivos ----------

  onFilesSelected(event: Event): void {
    if (this.isDisabled) {
      return;
    }
    const input = event.target as HTMLInputElement;
    if (input.files) {
      this.processFiles(Array.from(input.files));
      input.value = '';
    }
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (this.isDisabled) {
      return;
    }
    this.isDragging = true;
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.isDragging = false;
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    if (this.isDisabled) {
      return;
    }
    this.isDragging = false;
    if (event.dataTransfer?.files?.length) {
      this.processFiles(Array.from(event.dataTransfer.files));
    }
  }

  @HostListener('document:paste', ['$event'])
  onDocumentPaste(event: ClipboardEvent): void {
    if (this.isDisabled) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    ) {
      return;
    }
    const files = this.extractImageFiles(event);
    if (files.length) {
      event.preventDefault();
      this.processFiles(files);
    }
  }

  private extractImageFiles(event: ClipboardEvent): File[] {
    const files: File[] = [];
    const items = event.clipboardData?.items;
    if (items) {
      for (const item of Array.from(items)) {
        const file = item.kind === 'file' ? item.getAsFile() : null;
        if (file && file.type.startsWith('image/')) {
          files.push(file);
        }
      }
    }
    if (files.length === 0) {
      Array.from(event.clipboardData?.files ?? []).forEach((file) => {
        if (file.type.startsWith('image/')) {
          files.push(file);
        }
      });
    }
    return files;
  }

  removePhoto(index: number): void {
    if (this.isDisabled || index < 0 || index >= this.thumbnails.length) {
      return;
    }
    const url = this.thumbnails[index];
    if (url) {
      URL.revokeObjectURL(url);
    }
    this.thumbnails.splice(index, 1);
    this.thumbMeta.splice(index, 1);
    this.selectedPhotos.splice(index, 1);
    const removed = this.photoMeta.splice(index, 1);
    this.notifyForm();
    if (removed[0]) {
      this.photoRemoved.emit(this.snapshotMeta(removed[0]));
    }
    const total = this.selectedPhotos.length;
    this.announce(
      total === 0 ? 'Todas las fotos eliminadas' : `Foto eliminada. Total: ${total} fotos`
    );
    setTimeout(() => {
      if (this.destroyed) {
        return;
      }
      if (total > 0) {
        this.focusThumbnail(Math.min(index, total - 1));
      } else {
        this.uploadContainer?.nativeElement.focus();
      }
    });
  }

  onDragStart(event: DragEvent, index: number): void {
    if (this.isDisabled) {
      return;
    }
    this.dragIndex = index;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData?.('text/plain', String(index));
    }
  }

  onThumbDragOver(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  }

  onThumbDrop(event: DragEvent, index: number): void {
    event.preventDefault();
    if (this.isDisabled || this.dragIndex === null) {
      return;
    }
    const from = this.dragIndex;
    this.dragIndex = null;
    this.applyMove(from, index);
  }

  onDragEnd(): void {
    this.dragIndex = null;
  }

  private applyMove(from: number, to: number): void {
    if (from === to || from < 0 || from >= this.thumbnails.length || to > this.thumbnails.length) {
      return;
    }
    const [thumbnail] = this.thumbnails.splice(from, 1);
    this.thumbnails.splice(to, 0, thumbnail);
    const [meta] = this.thumbMeta.splice(from, 1);
    this.thumbMeta.splice(to, 0, meta);
    const [photo] = this.selectedPhotos.splice(from, 1);
    this.selectedPhotos.splice(to, 0, photo);
    const [photoMeta] = this.photoMeta.splice(from, 1);
    this.photoMeta.splice(to, 0, photoMeta);
    this.notifyForm();
    this.reordered.emit({ from, to });
  }

  // ---------- Reordenado táctil (long-press) ----------

  onTouchStart(event: TouchEvent, index: number): void {
    if (this.isDisabled || this.thumbnails.length < 2) {
      return;
    }
    const touch = event.touches[0];
    this.touchStartX = touch.clientX;
    this.touchStartY = touch.clientY;
    this.touchTimer = setTimeout(() => {
      this.ngZone.run(() => {
        this.touchDragIndex = index;
        this.isTouchDragging = true;
        this.touchInsertIndex = index;
        this.touchDragSize = this.measureThumbSize(index);
        this.setTouchPosition(touch);
      });
    }, 400);
  }

  onTouchMove(event: TouchEvent): void {
    if (!this.isTouchDragging) {
      return;
    }
    const touch = event.touches[0];
    event.preventDefault();
    this.setTouchPosition(touch);
    this.computeInsertIndex(touch.clientX, touch.clientY);
  }

  onTouchEnd(): void {
    this.clearTouchTimer();
    if (this.touchDragIndex === null) {
      return;
    }
    const from = this.touchDragIndex;
    const to = this.touchInsertIndex;
    this.touchDragIndex = null;
    this.isTouchDragging = false;
    this.touchInsertIndex = -1;
    this.touchDragSize = 0;
    this.applyMove(from, to);
  }

  onTouchCancel(): void {
    this.clearTouchTimer();
    this.touchDragIndex = null;
    this.isTouchDragging = false;
    this.touchInsertIndex = -1;
    this.touchDragSize = 0;
  }

  private clearTouchTimer(): void {
    if (this.touchTimer) {
      clearTimeout(this.touchTimer);
      this.touchTimer = undefined;
    }
  }

  private measureThumbSize(index: number): number {
    const thumb = this.thumbnailsEl?.nativeElement.children[index] as HTMLElement | undefined;
    const width = thumb?.getBoundingClientRect().width ?? 0;
    return width > 0 ? width : this.thumbnailSize;
  }

  private setTouchPosition(touch: Touch): void {
    this.touchDragX = touch.clientX;
    this.touchDragY = touch.clientY;
  }

  private computeInsertIndex(clientX: number, clientY: number): void {
    if (!this.thumbnailsEl) {
      return;
    }
    const thumbs = Array.from(this.thumbnailsEl.nativeElement.children) as HTMLElement[];
    if (thumbs.length === 0) {
      return;
    }
    let nearest = 0;
    let nearestDist = Infinity;
    thumbs.forEach((thumb, i) => {
      const r = thumb.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const d = Math.hypot(clientX - cx, clientY - cy);
      if (d < nearestDist) {
        nearestDist = d;
        nearest = i;
      }
    });
    const rect = thumbs[nearest].getBoundingClientRect();
    this.touchInsertIndex = clientX >= rect.left + rect.width / 2 ? nearest + 1 : nearest;
  }

  clearPhotos(): void {
    if (this.isDisabled) {
      return;
    }
    const removed = this.photoMeta.splice(0);
    this.clearThumbnails();
    this.selectedPhotos = [];
    this.notifyForm();
    removed.forEach((meta) => this.photoRemoved.emit(this.snapshotMeta(meta)));
    this.announce('Todas las fotos eliminadas');
    setTimeout(() => {
      if (!this.destroyed) {
        this.uploadContainer?.nativeElement.focus();
      }
    });
  }

  // ---------- HEIC/HEIF (fotos de iPhone) ----------

  private static readonly HEIC_MIME = /^image\/(heic|heif)(-sequence)?$/;

  /** Whether a file is a HEIC/HEIF image (by MIME type or extension — some OS report an empty type). */
  private isHeicFile(file: File): boolean {
    if (PhotoUploaderComponent.HEIC_MIME.test(file.type.toLowerCase())) {
      return true;
    }
    const name = file.name.toLowerCase();
    return name.endsWith('.heic') || name.endsWith('.heif');
  }

  /**
   * Converts every HEIC/HEIF file of the batch to JPEG, keeping the original order.
   * The decoder (`heic2any`) is lazy-loaded only when a HEIC file actually arrives,
   * so regular batches never pay its cost. Files that fail to decode are kept as-is.
   */
  private async convertHeicFiles(
    files: File[],
    signal?: AbortSignal
  ): Promise<{ files: File[]; converted: number }> {
    const result = [...files];
    let converted = 0;
    for (let i = 0; i < files.length; i++) {
      if (signal?.aborted) {
        break;
      }
      if (!this.isHeicFile(files[i])) {
        continue;
      }
      try {
        const jpeg = await this.heicToJpeg(files[i]);
        if (jpeg) {
          result[i] = jpeg;
          converted++;
        }
      } catch {
        // Decoder unavailable or corrupt file: keep the original file.
      }
    }
    return { files: result, converted };
  }

  /** Decodes a HEIC/HEIF file and re-encodes it as JPEG at the configured quality. */
  protected async heicToJpeg(file: File): Promise<File | null> {
    const { default: heic2any } = await import('heic2any');
    const output = await heic2any({ blob: file, toType: 'image/jpeg', quality: this.quality });
    const blob = Array.isArray(output) ? output[0] : output;
    if (!blob) {
      return null;
    }
    const baseName = file.name.replace(/\.hei[cf]$/i, '');
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
  }

  private async processFiles(files: File[]): Promise<void> {
    let accepted: File[] = [];
    files.forEach((file) => {
      if (!file.type.startsWith('image/')) {
        return;
      }
      accepted.push(file);
    });

    if (accepted.length === 0) {
      return;
    }

    if (this.maxFiles !== undefined && accepted.length > this.maxFiles) {
      // The batch alone exceeds the limit: keep the first photos of the batch
      // (consistent with auto-evicting the oldest selected photos).
      accepted = accepted.slice(0, this.maxFiles);
    }

    const controller = new AbortController();
    this.activeBatches.add(controller);
    const signal = controller.signal;
    try {
      // Files exactly as the user provided them, index-aligned with the batch
      // (HEIC conversion and compression both preserve the order).
      const originals = [...accepted];

      // HEIC/HEIF → JPEG. This only awaits when the batch contains HEIC files,
      // so plain image batches keep their synchronous behaviour.
      let heicConverted = 0;
      if (accepted.some((file) => this.isHeicFile(file))) {
        const conversion = await this.convertHeicFiles(accepted, signal);
        accepted = conversion.files;
        heicConverted = conversion.converted;
      }

      if (signal.aborted) {
        // Cancelled during HEIC conversion: nothing has been added yet.
        this.ngZone.run(() => this.finishCancelled(originals));
        return;
      }

      if (!this.isCompressionEnabled()) {
        this.addPhotos(accepted, heicConverted, originals);
        return;
      }

      const processed = await this.compressImages(accepted, signal);
      const keptFiles: File[] = [];
      const keptOriginals: File[] = [];
      const keptErrors: (string | undefined)[] = [];
      const discarded: File[] = [];
      // Plain `for` (not `forEach`): cancelled entries leave holes in the
      // result array, and `forEach` skips them.
      for (let i = 0; i < processed.length; i++) {
        const result = processed[i];
        if (result) {
          keptFiles.push(result.file);
          keptOriginals.push(originals[i]);
          keptErrors.push(result.error);
        } else {
          discarded.push(originals[i]);
        }
      }
      this.ngZone.run(() => {
        if (this.destroyed) {
          return;
        }
        if (keptFiles.length > 0) {
          this.addPhotos(keptFiles, heicConverted, keptOriginals, keptErrors);
        }
        if (signal.aborted && discarded.length > 0) {
          this.finishCancelled(discarded);
        }
      });
    } finally {
      this.activeBatches.delete(controller);
    }
  }

  /** Announces a cancellation and emits the originals that were discarded. */
  private finishCancelled(discarded: File[]): void {
    if (this.destroyed || discarded.length === 0) {
      return;
    }
    this.cancelled.emit(discarded);
    this.announce(
      discarded.length === 1
        ? 'Procesamiento cancelado. 1 foto descartada'
        : `Procesamiento cancelado. ${discarded.length} fotos descartadas`
    );
  }

  private addPhotos(
    files: File[],
    heicConverted = 0,
    originals?: File[],
    errors?: (string | undefined)[]
  ): void {
    let evicted = 0;
    if (this.maxFiles !== undefined) {
      const excess = this.selectedPhotos.length + files.length - this.maxFiles;
      if (excess > 0) {
        evicted = this.evictOldest(excess);
      }
    }

    const startIndex = this.thumbnails.length;
    const added: PhotoMeta[] = [];
    files.forEach((file, i) => {
      const original = originals?.[i] ?? file;
      this.thumbnails.push(URL.createObjectURL(file));
      this.thumbMeta.push(null);
      this.selectedPhotos.push(file);
      const meta: PhotoMeta = {
        file,
        original,
        dimension: null,
        compressionRatio: original.size > 0 ? file.size / original.size : null
      };
      if (errors?.[i]) {
        meta.error = errors[i];
      }
      this.photoMeta.push(meta);
      added.push(meta);
    });
    this.notifyForm();
    const total = this.selectedPhotos.length;
    let message =
      files.length === 1
        ? `Foto añadida. Total: ${total} fotos`
        : `Se añadieron ${files.length} fotos. Total: ${total} fotos`;
    if (evicted > 0) {
      message += `, ${evicted} ${evicted === 1 ? 'foto antigua eliminada' : 'fotos antiguas eliminadas'} por el límite de ${this.maxFiles}`;
    }
    if (heicConverted > 0) {
      message += `, ${heicConverted} ${heicConverted === 1 ? 'HEIC convertido' : 'HEIC convertidos'} a JPEG`;
    }
    this.announce(message);
    if (added.length > 0) {
      this.photoAdded.emit(added.map((meta) => this.snapshotMeta(meta)));
    }
    files.forEach((_, i) => this.queueDimsLoad(startIndex + i));
  }

  /** Removes the oldest photos (front of the list) until `count` slots are free. */
  private evictOldest(count: number): number {
    let removed = 0;
    while (removed < count && this.selectedPhotos.length > 0) {
      const url = this.thumbnails.shift();
      if (url) {
        URL.revokeObjectURL(url);
      }
      this.thumbMeta.shift();
      this.selectedPhotos.shift();
      const evicted = this.photoMeta.shift();
      if (evicted) {
        this.photoRemoved.emit(this.snapshotMeta(evicted));
      }
      removed++;
    }
    return removed;
  }

  // ---------- Cancelación y retry ----------

  /**
   * Cancels every batch currently being processed. Tasks that have not started
   * yet are discarded (their originals are emitted through `cancelled`); tasks
   * already in flight run to completion and their results are kept.
   */
  cancelProcessing(): void {
    if (!this.isProcessing) {
      return;
    }
    this.activeBatches.forEach((controller) => controller.abort());
  }

  /** Error message of the photo at `index`, or `null` when it processed fine. */
  thumbError(index: number): string | null {
    return this.photoMeta[index]?.error ?? null;
  }

  /** Whether the photo at `index` is currently being retried. */
  isRetrying(index: number): boolean {
    return this.retryingIndices.has(index);
  }

  /**
   * Re-runs HEIC conversion + compression for a photo that failed (`error` set),
   * working on its original file. On success the file, thumbnail and metadata are
   * replaced and the error is cleared; on failure the error stays in place.
   */
  async retry(index: number): Promise<void> {
    if (this.isDisabled || index < 0 || index >= this.selectedPhotos.length) {
      return;
    }
    const meta = this.photoMeta[index];
    if (!meta || !meta.error || this.retryingIndices.has(index)) {
      return;
    }
    this.retryingIndices.add(index);
    try {
      let file = meta.original;
      if (this.isHeicFile(file)) {
        const jpeg = await this.heicToJpeg(file);
        if (jpeg) {
          file = jpeg;
        }
      }
      let error: string | undefined;
      if (this.isCompressionEnabled()) {
        const result = await this.compressImage(file);
        file = result.file;
        error = result.error;
      }
      this.ngZone.run(() => {
        if (this.destroyed) {
          return;
        }
        if (error) {
          meta.error = error;
          this.announce('No se pudo procesar la foto de nuevo');
          return;
        }
        const oldUrl = this.thumbnails[index];
        if (oldUrl) {
          URL.revokeObjectURL(oldUrl);
        }
        this.thumbnails[index] = URL.createObjectURL(file);
        this.thumbMeta[index] = null;
        this.selectedPhotos[index] = file;
        meta.file = file;
        delete meta.error;
        meta.dimension = null;
        meta.compressionRatio = meta.original.size > 0 ? file.size / meta.original.size : null;
        this.notifyForm();
        this.queueDimsLoad(index);
        this.announce('Foto procesada correctamente');
      });
    } catch (err) {
      this.ngZone.run(() => {
        if (this.destroyed) {
          return;
        }
        meta.error = err instanceof Error ? err.message : 'Retry failed';
        this.announce('No se pudo procesar la foto de nuevo');
      });
    } finally {
      this.retryingIndices.delete(index);
    }
  }

  private isCompressionEnabled(): boolean {
    return this.maxWidth != null || this.maxHeight != null || this.pngCompression != null;
  }

  /** Quality actually applied to JPEG/WebP output: `jpgQuality` (clamped to 0–1) overrides `quality`. */
  private effectiveJpegQuality(): number {
    const quality = this.jpgQuality;
    return Number.isFinite(quality)
      ? Math.min(1, Math.max(0, quality as number))
      : this.quality;
  }

  /** PNG effort level (0–9), or `null` when `pngCompression` is not configured. */
  private effectivePngLevel(): number | null {
    const level = this.pngCompression;
    if (level == null || !Number.isFinite(level)) {
      return null;
    }
    return Math.min(9, Math.max(0, Math.floor(level)));
  }

  /** Whether this file will be encoded by the built-in PNG encoder (bypasses the Web Worker). */
  private usesBuiltinPngEncoder(mime: string): boolean {
    return mime === 'image/png' && this.effectivePngLevel() !== null;
  }

  /**
   * Compresses the batch running at most `compressionConcurrency` tasks in parallel.
   * Results are stored by index, so the original order is always preserved no matter
   * which task finishes first. Values below 1 (or non-finite) fall back to 1.
   *
   * When `signal` aborts, no new task is started: entries already completed (or
   * already in flight) keep their result, while the not-yet-started ones stay
   * `undefined` so the caller can discard them.
   */
  private async compressImages(
    files: File[],
    signal?: AbortSignal
  ): Promise<({ file: File; error?: string } | undefined)[]> {
    const limit = Number.isFinite(this.compressionConcurrency)
      ? Math.max(1, Math.floor(this.compressionConcurrency))
      : 1;
    const result = new Array<{ file: File; error?: string } | undefined>(files.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < files.length && !signal?.aborted) {
        // Single-threaded event loop: read + increment happen atomically.
        const index = nextIndex++;
        result[index] = await this.compressImage(files[index]);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(limit, files.length) }, () => worker())
    );
    return result;
  }

  private async compressImage(file: File): Promise<{ file: File; error?: string }> {
    const mime = file.type;
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) {
      return { file };
    }

    const orientation = mime === 'image/jpeg' ? await this.readExifOrientation(file) : 1;

    // PNGs with a configured level need the built-in encoder, which only runs
    // on the main thread — the worker's encoder cannot honour `pngCompression`.
    if (this.enableWorker && !this.usesBuiltinPngEncoder(mime)) {
      try {
        return { file: await this.compressInWorker(file, orientation) };
      } catch {
        // Worker unavailable (CSP, unsupported APIs or decode error):
        // compression still happens on the main thread below.
      }
    }
    return this.compressImageOnMainThread(file, orientation);
  }

  // ---------- Web Worker (re-encoding off the main thread) ----------

  /** Off-main-thread path: decode + scale + encode inside the Web Worker. */
  private compressInWorker(file: File, orientation: number): Promise<File> {
    const worker = this.ensureCompressionWorker();
    if (!worker) {
      return Promise.reject(new Error('Compression worker unavailable'));
    }
    return new Promise<File>((resolve, reject) => {
      const id = ++this.workerMsgId;
      this.workerPending.set(id, { file, resolve, reject });
      worker.postMessage({
        id,
        blob: file,
        maxWidth: this.maxWidth,
        maxHeight: this.maxHeight,
        quality: this.effectiveJpegQuality(),
        mime: file.type,
        orientation
      });
    });
  }

  /** Lazily creates the single worker instance of this component. */
  private ensureCompressionWorker(): Worker | null {
    if (this.workerBroken) {
      return null;
    }
    if (this.compressionWorker) {
      return this.compressionWorker;
    }
    if (
      typeof Worker === 'undefined' ||
      typeof OffscreenCanvas === 'undefined' ||
      typeof createImageBitmap === 'undefined'
    ) {
      return null;
    }
    try {
      const url = URL.createObjectURL(
        new Blob([COMPRESSION_WORKER_SOURCE], { type: 'text/javascript' })
      );
      const worker = new Worker(url);
      worker.onmessage = (event: MessageEvent) => this.handleWorkerMessage(event);
      worker.onerror = () => this.handleWorkerFailure();
      this.workerBlobUrl = url;
      this.compressionWorker = worker;
      return worker;
    } catch {
      // CSP blocking blob: workers — fall back permanently to the main thread.
      this.workerBroken = true;
      return null;
    }
  }

  private handleWorkerMessage(event: MessageEvent): void {
    const data = event.data as { id: number; keep?: boolean; blob?: Blob; error?: string };
    const pending = this.workerPending.get(data.id);
    if (!pending) {
      return;
    }
    this.workerPending.delete(data.id);
    if (data.blob) {
      pending.resolve(
        new File([data.blob], pending.file.name, { type: data.blob.type || pending.file.type })
      );
    } else if (data.keep) {
      pending.resolve(pending.file);
    } else {
      pending.reject(new Error(data.error ?? 'Worker compression failed'));
    }
  }

  /** The worker itself broke (e.g. CSP ran it but killed it): fail all in-flight requests. */
  private handleWorkerFailure(): void {
    this.workerBroken = true;
    const pending = [...this.workerPending.values()];
    this.terminateWorker();
    pending.forEach((entry) => entry.reject(new Error('Compression worker failed')));
  }

  private terminateWorker(): void {
    if (this.compressionWorker) {
      this.compressionWorker.terminate();
      this.compressionWorker = undefined;
    }
    if (this.workerBlobUrl) {
      URL.revokeObjectURL(this.workerBlobUrl);
      this.workerBlobUrl = undefined;
    }
    this.workerPending.clear();
  }

  // ---------- Main-thread path (fallback / enableWorker = false) ----------

  private compressImageOnMainThread(
    file: File,
    orientation: number
  ): Promise<{ file: File; error?: string }> {
    const mime = file.type;
    // A configured PNG level must be honoured even when no scaling is needed.
    const forceEncode = this.usesBuiltinPngEncoder(mime);
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = async () => {
        URL.revokeObjectURL(url);
        const width = image.naturalWidth;
        const height = image.naturalHeight;
        const maxWidth = this.maxWidth ?? width;
        const maxHeight = this.maxHeight ?? height;
        const scale = Math.min(1, maxWidth / width, maxHeight / height);
        if (scale >= 1 && orientation <= 1 && !forceEncode) {
          resolve({ file });
          return;
        }
        const outW = Math.max(1, Math.round(width * scale));
        const outH = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ file });
          return;
        }
        ctx.drawImage(image, 0, 0, outW, outH);
        let blob: Blob | null = null;
        try {
          blob = await this.encodeCanvas(canvas, mime);
        } catch {
          blob = null;
        }
        if (!blob) {
          resolve({ file });
          return;
        }
        resolve({ file: new File([blob], file.name, { type: mime }) });
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        // The image could not be decoded: keep the original and surface the error.
        resolve({ file, error: 'Image could not be decoded; the original file was kept' });
      };
      image.src = url;
    });
  }

  /**
   * Encodes a canvas honouring the per-format settings: PNGs with a configured
   * `pngCompression` level go through the built-in encoder (the browser ignores
   * quality for PNG); everything else uses the browser's `toBlob` with the
   * effective JPEG/WebP quality. Returns `null` when encoding fails.
   */
  private async encodeCanvas(canvas: HTMLCanvasElement, mime: string): Promise<Blob | null> {
    const level = mime === 'image/png' ? this.effectivePngLevel() : null;
    if (level !== null) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const encoded = await encodePng(
          ctx.getImageData(0, 0, canvas.width, canvas.height),
          level
        );
        if (encoded) {
          return encoded;
        }
        // Environment cannot encode (no CompressionStream): fall back below.
      }
    }
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), mime, this.effectiveJpegQuality());
    });
  }

  private async readExifOrientation(file: File): Promise<number> {
    try {
      const buffer = await file.slice(0, 128 * 1024).arrayBuffer();
      return this.parseExifOrientation(new Uint8Array(buffer));
    } catch {
      return 1;
    }
  }

  private parseExifOrientation(bytes: Uint8Array): number {
    if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      return 1;
    }
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        break;
      }
      while (bytes[offset] === 0xff) {
        offset++;
      }
      const marker = bytes[offset];
      offset++;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > bytes.length) {
        break;
      }
      const length = (bytes[offset] << 8) | bytes[offset + 1];
      offset += 2;
      if (length < 2) {
        break;
      }
      if (marker === 0xe1) {
        const orientation = this.parseExif(bytes, offset, length - 2);
        if (orientation >= 2 && orientation <= 8) {
          return orientation;
        }
      }
      if (marker === 0xda) {
        break;
      }
      offset += length - 2;
    }
    return 1;
  }

  private parseExif(bytes: Uint8Array, start: number, segmentLength: number): number {
    const end = start + segmentLength;
    const signature = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
    if (start + signature.length > end) {
      return 1;
    }
    for (let i = 0; i < signature.length; i++) {
      if (bytes[start + i] !== signature[i]) {
        return 1;
      }
    }

    const tiffStart = start + signature.length;
    const littleEndian = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
    const bigEndian = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
    if (!littleEndian && !bigEndian) {
      return 1;
    }

    const getU16 = (o: number): number =>
      littleEndian ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1];
    const getU32 = (o: number): number =>
      littleEndian
        ? bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)
        : (bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3];

    if (tiffStart + 8 > end || getU16(tiffStart + 2) !== 0x2a) {
      return 1;
    }
    const ifd0 = getU32(tiffStart + 4);
    let p = tiffStart + ifd0;
    if (p + 2 > end) {
      return 1;
    }
    const entries = getU16(p);
    p += 2;
    for (let i = 0; i < entries; i++) {
      const entry = p + i * 12;
      if (entry + 12 > end) {
        return 1;
      }
      if (getU16(entry) === 0x0112) {
        return getU16(entry + 8);
      }
    }
    return 1;
  }

  private clearThumbnails(): void {
    this.thumbnails.forEach((url) => URL.revokeObjectURL(url));
    this.thumbnails = [];
    this.thumbMeta = [];
  }

  private notifyForm(): void {
    this.onChange(this.selectedPhotos);
    this.onTouched();
  }

  // ---------- Cámara ----------

  cameraFacing: 'environment' | 'user' = 'environment';
  cameraZoom = 1;
  cameraZoomMax = 3;
  zoomSupported = false;
  cameraFlash = false;
  flashSupported = false;
  private pinchStartDistance = 0;
  private pinchStartZoom = 1;

  async openCamera(facing: 'environment' | 'user' = this.cameraFacing): Promise<void> {
    if (this.isDisabled) {
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      console.error('No se pudo acceder a la cámara: getUserMedia no está disponible');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing }
      });
      this.stopStream();
      this.videoStream = stream;
      this.cameraFacing = facing;
      this.isCameraOpen = true;
      this.cameraZoom = 1;
      this.setupCameraCapabilities();
      this.announce('Cámara abierta');
      setTimeout(() => {
        if (this.destroyed) {
          return;
        }
        if (this.videoElement) {
          this.videoElement.nativeElement.srcObject = this.videoStream!;
        }
        this.captureButton?.nativeElement.focus();
      });
    } catch (err) {
      console.error('No se pudo acceder a la cámara', err);
    }
  }

  async switchCamera(): Promise<void> {
    const next = this.cameraFacing === 'environment' ? 'user' : 'environment';
    await this.openCamera(next);
  }

  setZoomFromEvent(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.setCameraZoom(Number.isFinite(value) ? value : 1);
  }

  async setCameraZoom(zoom: number): Promise<void> {
    const next = Math.min(Math.max(zoom, 1), this.cameraZoomMax);
    this.cameraZoom = next;
    const track = this.videoStream?.getVideoTracks()[0];
    if (track && this.zoomSupported && typeof track.applyConstraints === 'function') {
      try {
        await track.applyConstraints(({ advanced: [{ zoom: next }] }) as unknown as MediaTrackConstraints);
      } catch {
        this.zoomSupported = false;
      }
    }
  }

  async toggleFlash(): Promise<void> {
    const track = this.videoStream?.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') {
      return;
    }
    const next = !this.cameraFlash;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet]
      } as MediaTrackConstraints);
      this.cameraFlash = next;
    } catch {
      this.flashSupported = false;
      this.cameraFlash = false;
    }
  }

  onCameraTouchStart(event: TouchEvent): void {
    if (event.touches.length === 2) {
      this.pinchStartDistance = this.pinchDistance(event);
      this.pinchStartZoom = this.cameraZoom;
    }
  }

  onCameraTouchMove(event: TouchEvent): void {
    if (event.touches.length === 2 && this.pinchStartDistance > 0) {
      event.preventDefault();
      const zoom = this.pinchStartZoom * (this.pinchDistance(event) / this.pinchStartDistance);
      this.setCameraZoom(zoom);
    }
  }

  onCameraTouchEnd(): void {
    this.pinchStartDistance = 0;
  }

  private pinchDistance(event: TouchEvent): number {
    const t = event.touches;
    return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  }

  private setupCameraCapabilities(): void {
    const track = this.videoStream?.getVideoTracks()[0];
    if (!track || typeof track.getCapabilities !== 'function') {
      this.zoomSupported = false;
      this.flashSupported = false;
      return;
    }
    const caps = track.getCapabilities() as {
      zoom?: { min?: number; max?: number };
      torch?: boolean;
    };
    if (caps.zoom && (caps.zoom.max ?? 1) > 1) {
      this.zoomSupported = true;
      this.cameraZoomMax = caps.zoom.max!;
    } else {
      this.zoomSupported = false;
      this.cameraZoomMax = 3;
    }
    this.flashSupported = Boolean(caps.torch);
    if (!this.flashSupported && typeof track.applyConstraints === 'function') {
      track
        .applyConstraints({
          advanced: [{ torch: false } as MediaTrackConstraintSet]
        } as MediaTrackConstraints)
        .then(() => (this.flashSupported = true))
        .catch(() => (this.flashSupported = false));
    }
  }

  takePhoto(): void {
    const video = this.videoElement?.nativeElement;
    if (!video || !this.videoStream) {
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    if (this.cameraZoom > 1 && !this.zoomSupported) {
      const zoom = this.cameraZoom;
      const srcW = video.videoWidth / zoom;
      const srcH = video.videoHeight / zoom;
      ctx.drawImage(
        video,
        (video.videoWidth - srcW) / 2,
        (video.videoHeight - srcH) / 2,
        srcW,
        srcH,
        0,
        0,
        canvas.width,
        canvas.height
      );
    } else {
      ctx.drawImage(video, 0, 0);
    }

    canvas.toBlob((blob) => {
      // toBlob es asíncrono y su callback corre fuera de la zona de Angular;
      // si mutáramos el estado fuera de ella la vista no se actualizaría
      // (cámara quedaba en negro y la miniatura solo aparecía al hacer clic).
      this.ngZone.run(() => {
        if (!blob) {
          return;
        }
        const file = new File([blob], `camera_${Date.now()}.jpg`, { type: 'image/jpeg' });
        this.processFiles([file]);
        this.closeCamera();
      });
    }, 'image/jpeg', 0.9);
  }

  closeCamera(): void {
    const wasOpen = this.isCameraOpen;
    this.stopStream();
    this.isCameraOpen = false;
    if (wasOpen) {
      this.announce('Cámara cerrada');
      setTimeout(() => {
        if (!this.destroyed) {
          this.cameraToggle?.nativeElement.focus();
        }
      });
    }
  }

  private stopStream(): void {
    this.videoStream?.getTracks().forEach((track) => track.stop());
    this.videoStream = undefined;
  }
}
