# Photo Uploader — Angular

[![npm version](https://img.shields.io/npm/v/ngx-photo-uploader.svg)](https://www.npmjs.com/package/ngx-photo-uploader)
[![npm downloads](https://img.shields.io/npm/dm/ngx-photo-uploader.svg)](https://www.npmjs.com/package/ngx-photo-uploader)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)

**Standalone** Angular component for uploading images via **click, drag & drop, or camera**, with built-in preview and full **Reactive Forms** support.

- Available on [npm](https://www.npmjs.com/package/ngx-photo-uploader)
- Source code lives in [`projects/photo-uploader`](projects/photo-uploader)

## Features

- **Standalone** component (no NgModule required)
- Multiple image selection
- Automatic preview (blob URLs via `URL.createObjectURL`)
- Drag & drop with visual feedback
- Paste images from the clipboard (Ctrl + V)
- Camera capture (`getUserMedia`) — front/rear switch, pinch zoom + slider, flash (torch) when supported
- **HEIC/HEIF support** (iPhone photos) — converted to JPEG, decoder lazy-loaded
- Image compression (`maxWidth`, `maxHeight`, `quality`)
- Per-format quality — `jpgQuality` (JPEG/WebP) and `pngCompression` (PNG effort 0–9, built-in encoder)
- Concurrent image compression with a configurable limit (`compressionConcurrency`, default 3)
- Web Worker re-encoding — the UI never freezes with large batches (automatic main-thread fallback)
- Per-image metadata (`{ file, original, dimension, compressionRatio, error }`) with granular events (`photoAdded`, `photoRemoved`, `reordered`, `ready`)
- Cancellable processing (`AbortController`) with per-thumbnail retry
- EXIF orientation correction (rotated phone photos display correctly)
- Reorder thumbnails — drag & drop on desktop, long-press on touch
- Responsive thumbnail grid — fluid, square thumbnails that adapt to any screen size
- Thumbnail badges showing dimensions and file size (toggle with `showBadges`)
- Crop tool (toggle with `enableCropping`) — pan, zoom and aspect-ratio frames (`1:1`, `4:3`, `3:4`, `16:9`, `9:16` or free)
- Custom empty state and per-thumbnail actions via content projection (`ng-template` `#placeholder` / `#thumbActions`)
- `maxFiles` counter ("3/5") with auto-eviction of the oldest photos
- **Reactive Forms** integration (`ControlValueAccessor`)
- Automatic disabled / enabled state with Forms
- Visual invalid state (`NgControl`)
- Reusable validators included
- Configurable visual inputs
- **Minimal dependencies** — Angular packages plus `heic2any` (HEIC decoder), lazy-loaded only when a HEIC file arrives

## Requirements

- Angular 19.2.20+

## Installation

```bash
npm install ngx-photo-uploader
```

## Basic usage

### With Reactive Forms

```ts
import { Component } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { PhotoUploaderComponent, photoMaxFiles, photoMaxSize } from 'ngx-photo-uploader';

@Component({
  standalone: true,
  imports: [ReactiveFormsModule, PhotoUploaderComponent],
  template: `
    <form [formGroup]="form">
      <photo-uploader formControlName="photos"></photo-uploader>
    </form>
  `
})
export class ExampleComponent {
  form = this.fb.group({
    photos: [
      [] as File[],
      [Validators.required, photoMaxFiles(3), photoMaxSize(2 * 1024 * 1024)]
    ]
  });

  constructor(private fb: FormBuilder) {}
}
```

The control value is always `File[]`, ready for `FormData`, REST APIs, or multipart uploads.

> ⚠️ **Note**: `Validators.required` does not flag empty arrays in Angular. Use the bundled `photoRequired` validator instead.

## Configurable inputs

| Input           | Type    | Default            | Description                 |
| --------------- | ------- | ------------------ | --------------------------- |
| `multiple`      | `boolean` | `true`           | Allow multiple photos       |
| `accept`        | `string` | `image/*`          | Accepted file types         |
| `maxFiles`      | `number` | *unlimited*        | Maximum number of photos — shows a "N/M" counter and auto-evicts the oldest |
| `maxWidth`      | `number` | *unlimited*        | Max width in px (keeps aspect ratio) |
| `maxHeight`     | `number` | *unlimited*        | Max height in px (keeps aspect ratio) |
| `quality`       | `number` | `0.9`              | JPEG/WebP compression quality (0-1) |
| `jpgQuality`    | `number` | falls back to `quality` | JPEG/WebP quality (0-1), overrides `quality` while compression runs |
| `pngCompression` | `number` | *disabled*        | PNG effort 0-9 (0 = stored, 9 = adaptive) — re-encodes PNGs even within the size limits |
| `compressionConcurrency` | `number` | `3` | Max images compressed simultaneously (min 1) |
| `enableWorker` | `boolean` | `true` | Compress in a Web Worker (main-thread fallback otherwise) |
| `height`        | `string` | `200px`            | Container height            |
| `thumbnailSize` | `number` | `100`              | Thumbnail size (px)         |
| `gap`           | `number` | `10`               | Space between thumbnails (px) |
| `rounded`       | `number` | `10`               | Corner radius (px)          |
| `placeholder`   | `string` | Default text       | Placeholder text            |
| `showBadges`    | `boolean` | `true`            | Show dimensions/size badges on thumbnails |
| `enableCropping` | `boolean` | `false`          | Show the crop button on each thumbnail |
| `cropAspect`    | `'free' \| '1:1' \| '4:3' \| '3:4' \| '16:9' \| '9:16'` | `free` | Crop frame aspect ratio |

### Example

```html
<photo-uploader
  formControlName="photos"
  [multiple]="true"
  [maxFiles]="5"
  height="280px"
  [thumbnailSize]="120"
  [gap]="16"
  [rounded]="16"
  placeholder="Drag your team photos here"
></photo-uploader>
```

## Camera

The component includes a **"Use camera"** button to capture images directly from the device:

- Mobile friendly
- Uses the rear camera (`facingMode: environment`)
- The capture is automatically converted to a `File` (JPEG)
- Tracks are stopped on close to avoid leaks

> Requires a **HTTPS** connection (or localhost) due to `getUserMedia`.

## Paste from clipboard

Press `Ctrl + V` (or `Cmd + V` on macOS) anywhere on the page to paste an image from the clipboard (e.g. screenshots). Pasted images are processed exactly like uploaded ones, so `maxFiles`, validators and compression all apply.

> The paste is not intercepted when the focus is inside an `input` or `textarea`.

## HEIC/HEIF

Photos taken with an iPhone (and many Android phones) are saved as **HEIC/HEIF**, a format most back-ends and browsers cannot process. The component converts these files to **JPEG** automatically on selection:

- Detection by MIME type (`image/heic`, `image/heif`, `image/*-sequence`) or by extension (`.heic` / `.heif`) when the OS reports an empty type
- The file is renamed (`IMG_0001.HEIC` → `IMG_0001.jpg`) and re-encoded with the configured `quality`
- Conversion runs **before** compression, so `maxWidth`, `maxHeight` and `quality` also apply to the result
- The decoder (`heic2any`) is loaded **lazily**, only when a HEIC file actually arrives — regular batches never pay its cost
- Files that fail to decode are kept as-is instead of being dropped
- The number of converted files is announced in the ARIA live region

## Image compression

Set `maxWidth` and/or `maxHeight` to automatically scale down images **before** they are emitted as `File`. The aspect ratio is preserved and the file is re-encoded with the configured `quality`.

```html
<photo-uploader
  formControlName="photos"
  [maxWidth]="1024"
  [maxHeight]="768"
  [quality]="0.8"
></photo-uploader>
```

- Only JPEG, PNG and WebP images are compressed; GIF and SVG are kept as-is.
- Images already within the limits are left untouched (no re-encoding) — unless `pngCompression` is set, which always re-encodes PNGs.
- Compression also applies to camera captures and pasted images.
- Images are compressed **concurrently**: at most `compressionConcurrency` tasks run in parallel (default `3`) while the original batch order is always preserved. Set it to `1` for fully sequential processing.

## Per-format quality

`quality` is a single knob shared by every format — and the browser's canvas encoder only honours it for JPEG/WebP. For finer control the component adds two inputs:

| Input | Applies to | Notes |
| ----- | ---------- | ----- |
| `jpgQuality` (0–1) | JPEG / WebP | Overrides `quality` while compression runs; ignored when `maxWidth`/`maxHeight` are not set (nothing is re-encoded) |
| `pngCompression` (0–9) | PNG | Encoded by a **built-in, dependency-free PNG encoder**; re-encodes PNGs even when they are already within the size limits |

```html
<photo-uploader
  formControlName="photos"
  [maxWidth]="1024"
  [jpgQuality]="0.75"
  [pngCompression]="9"
></photo-uploader>
```

`pngCompression` effort levels:

| Level | Strategy |
| ----- | -------- |
| `0` | Stored (uncompressed) — fastest, largest output |
| `1`–`2` | No filter |
| `3`–`4` | `Sub` filter |
| `5`–`6` | `Up` filter |
| `7`–`8` | `Paeth` filter |
| `9` | Adaptive — all five filters are tried per row and the smallest wins (libpng heuristic) |

Notes:

- **Zero new dependencies**: the encoder ships inside the library and uses the browser's built-in `CompressionStream`. When that API is missing, it falls back to the browser's own PNG encoder (the level is then ignored).
- PNGs with `pngCompression` are encoded **on the main thread** — the Web Worker's encoder cannot honour the level; JPEG/WebP keep running in the worker.
- Setting `pngCompression` on its own enables PNG processing — no `maxWidth`/`maxHeight` required.
- Levels `1`–`9` differ in the row-filter strategy (the browser's deflate level is fixed); `0` produces a truly uncompressed stream.

## Web Worker

The heavy re-encoding (decode → resize → encode) runs inside a **Web Worker**, so the UI thread stays responsive even when uploading large batches of big photos:

- The worker source is inlined in the bundle — no extra assets and no bundler configuration are needed in the consuming app
- Automatic **fallback to the main thread** whenever Workers are unavailable (CSP without `worker-src blob:`, SSR, unsupported browsers) — compression never fails because of it, it just runs where it always did
- Disable it explicitly with `[enableWorker]="false"`
- The worker is created lazily (only when a batch is actually compressed) and terminated together with the component
- PNGs with `pngCompression` bypass the worker and are encoded on the main thread by the built-in encoder

## EXIF orientation

Photos taken with a phone or camera often carry an EXIF orientation flag (rotation), so they appear rotated in browsers. When compression is enabled, the component reads the flag from **JPEG** files and **bakes the correct rotation** into the re-encoded image — the emitted file no longer depends on the EXIF flag and always displays upright.

- EXIF is read from JPEG files only; PNG and WebP are re-encoded as-is and GIF/SVG are never touched.
- Applied on upload, camera capture and paste.
- Without compression settings, the original file is preserved as-is; the preview still displays correctly because browsers render images with EXIF orientation by default (`image-orientation: from-image`).

## Image reordering

Thumbnails can be reordered in two ways:

- **Drag & drop** (mouse/desktop): drag a thumbnail and drop it on another position.
- **Touch** (mobile): press and hold the drag handle (`long-press`) to pick it up, then drag with your finger. A floating preview follows your finger and the target position is highlighted.

The emitted `File[]` follows the new order, so the images are uploaded in the order the user left them.

- Only the order changes — files are **not** re-encoded on reorder.
- Works with `Reactive Forms`: the control value reflects the new order immediately.

## Cropping

Enable the crop button on every thumbnail with `enableCropping`:

```html
<photo-uploader formControlName="photos" [enableCropping]="true" cropAspect="1:1"></photo-uploader>
```

- A dialog opens with the image on a fixed stage and a frame in the configured aspect ratio (`cropAspect`, default `free` = full stage).
- **Pan**: drag with the mouse/finger, or use the arrow keys (`Shift` for 1px precision).
- **Zoom**: slider or `+` / `-` keys (1×–4×). Offsets are clamped so the frame is always covered.
- **Apply**: the selected region is re-encoded at source resolution (`quality`, JPEG/PNG/WebP preserved) and replaces the thumbnail — the form emits the new `File[]` immediately.
- **Cancel**: `Escape`, the backdrop or the "Cancelar" button close the dialog and focus returns to the crop button.
- The dialog is fully accessible (`role="dialog"`, `aria-modal`, labelled title, sr-only instructions, live-region announcements).

## Maximum number of photos

Set `maxFiles` to cap how many photos the user can select:

```html
<photo-uploader formControlName="photos" [maxFiles]="5"></photo-uploader>
```

- A **"N/M" counter** is rendered in the actions bar (turns red once the limit is reached), with an accessible label such as `3 de 5 fotos`.
- When new photos would exceed the limit, the **oldest photos are auto-evicted** (removed from the front of the list) so the newest ones always fit — the live region announces the eviction.
- A single batch larger than `maxFiles` keeps the first photos of the batch.
- The `photoMaxFiles` validator still flags the control as invalid when the limit is exceeded by other means (e.g. `writeValue`).

## Content projection

Two optional `<ng-template>`s let you customise the empty state and add your own actions to every thumbnail.

### Custom placeholder

```html
<photo-uploader formControlName="photos">
  <ng-template #placeholder>
    <div>Drop your job-site photos here</div>
  </ng-template>
</photo-uploader>
```

- Rendered instead of the default icon + `placeholder` text whenever there are no photos.
- Context: `let-ph="placeholder"` exposes the current `placeholder` input value.

### Per-thumbnail actions

```html
<photo-uploader formControlName="photos" [enableCropping]="true">
  <ng-template
    #thumbActions
    let-file
    let-index="index"
    let-total="total"
    let-disabled="disabled"
    let-remove="remove"
    let-crop="crop"
  >
    <button type="button" (click)="tag(file)">Tag</button>
    <button type="button" (click)="remove()">Remove</button>
  </ng-template>
</photo-uploader>
```

The template is rendered inside every thumbnail as a bottom overlay (`.thumb-actions`):

| Context                     | Type         | Description                                     |
| --------------------------- | ------------ | ----------------------------------------------- |
| `let-file`                  | `File`       | Photo behind the thumbnail (implicit context)   |
| `let-index="index"`         | `number`     | Zero-based position of the photo                |
| `let-total="total"`         | `number`     | Total number of photos                          |
| `let-disabled="disabled"`   | `boolean`    | Whether the control is currently disabled       |
| `let-remove="remove"`       | `() => void` | Removes the photo (same as the built-in button) |
| `let-crop="crop"`           | `() => void` | Opens the crop dialog for the photo             |

Notes:

- The built-in remove/crop buttons keep rendering — your actions are added alongside them.
- The badges move up while custom actions are shown; tune the offset with the `--thumb-actions-height` CSS custom property (default `34px`).
- Arrow-key reordering is ignored while focus is inside your actions, so your buttons keep their own keyboard behaviour.

## Metadata & events

Every photo carries its own metadata, exposed through the `metadata` getter and five granular outputs:

```ts
interface PhotoMeta {
  file: File; // final file (after HEIC conversion, compression and/or cropping)
  original: File; // file exactly as the user selected, dropped, pasted or captured it
  dimension: { width: number; height: number } | null; // final dimensions (null until read)
  compressionRatio: number | null; // file.size / original.size (0.05 = 5% of the original)
  error?: string; // set when the photo could not be processed (the original is kept)
}
```

| Output         | Payload        | When it fires                                                                       |
| -------------- | -------------- | ----------------------------------------------------------------------------------- |
| `photoAdded`   | `PhotoMeta[]`  | After a batch of photos is added                                                    |
| `photoRemoved` | `PhotoMeta`    | A photo leaves the list (remove button, `clearPhotos()` or `maxFiles` auto-eviction) |
| `reordered`    | `{ from, to }` | A photo is moved (drag & drop, touch long-press or arrow keys)                      |
| `ready`        | `PhotoMeta[]`  | Every current photo has complete metadata (dimensions already read)                 |
| `cancelled`    | `File[]`       | Processing was cancelled with `cancelProcessing()` — the discarded original files    |

```html
<photo-uploader
  (photoAdded)="onAdded($event)"
  (photoRemoved)="onRemoved($event)"
  (reordered)="onReordered($event)"
  (ready)="onReady($event)"
  (cancelled)="onCancelled($event)"
/>
```

```ts
import { PhotoMeta } from 'ngx-photo-uploader';

onAdded(photos: PhotoMeta[]) {
  console.log(photos.map((p) => `${p.original.name} → ${p.file.name} (${p.compressionRatio})`));
}
```

Notes:

- The `metadata` getter returns the current snapshot aligned with `selectedPhotos` (same order and length); mutating it never affects the component.
- Events carry **snapshots**, not live references — subscribe to `photoAdded` / `ready` to be notified of changes.
- `photoAdded` fires right away, while `dimension` is still `null`; use `ready` when you need the final dimensions.
- `compressionRatio` compares the final file against the **original** (`1` = unchanged), so it stays meaningful after HEIC conversion and cropping.
- When a photo cannot be decoded, it is kept as-is and `error` explains what happened — the upload never fails because of it.

## Cancellation & retry

Long batches can be cancelled mid-flight, and photos that failed to process can be retried individually:

- **`isProcessing`** — `true` while a batch is being converted/compressed. A **"Cancelar procesamiento"** button appears automatically in the actions row while it's `true`.
- **`cancelProcessing()`** — aborts every running batch via `AbortController`. Tasks that had not started yet are **discarded** and emitted through the `cancelled` output with their original files; tasks already in flight run to completion and their results are kept.
- **`retry(index)`** — re-runs HEIC conversion + compression for the photo at `index` using its **original** file. On success the file, thumbnail and metadata are replaced and `error` is cleared; on failure the error stays in place. A retry button (↻) is rendered on every thumbnail whose metadata carries an `error`.

```html
<photo-uploader formControlName="photos" [maxWidth]="1024" (cancelled)="onCancelled($event)" />
```

```ts
onCancelled(discarded: File[]) {
  console.log('Cancelled:', discarded.map((f) => f.name)); // originals that were never added
}
```

Notes:

- Cancellation never removes photos that were **already added** — only the pending work of the current batch is discarded.
- `photoAdded` still fires for the photos that completed before the cancellation.
- While a retry runs, its button is disabled — `isRetrying(index)` reflects it.
- The retry button carries the failure message as its `title`, so the reason is available on hover and to test automation.

## Bundled validators

The library exports reusable validators:

```ts
import {
  photoRequired,
  photoMaxFiles,
  photoMaxSize,
  photoAllowedTypes
} from 'ngx-photo-uploader';
```

```ts
this.form = this.fb.group({
  photos: [
    [] as File[],
    [
      photoRequired,
      photoMaxFiles(5),
      photoMaxSize(2 * 1024 * 1024),
      photoAllowedTypes(['image/png', 'image/jpeg'])
    ]
  ]
});
```

### Error handling

```html
<div *ngIf="form.controls.photos.touched">
  <small *ngIf="form.controls.photos.errors?.required">
    You must upload at least one image
  </small>
  <small *ngIf="form.controls.photos.errors?.maxFiles">
    Maximum {{ form.controls.photos.errors.maxFiles.max }} images
  </small>
  <small *ngIf="form.controls.photos.errors?.maxSize">
    The file {{ form.controls.photos.errors.maxSize.fileName }}
    exceeds the allowed size
  </small>
</div>
```

## Accessibility & states

- Automatic disabled state with Forms
- Visual invalid state (red border + `aria-invalid`) via `NgControl`
- Focusable drop zone (`role="button"`, `tabindex`) — opens the file picker with `Enter` / `Space` and includes a screen-reader hint (`aria-describedby`)
- Keyboard drag-reorder: focus a thumbnail and move it with `←` `→` / `Home` / `End`
- Focus management: focus moves to the next thumbnail (or the drop zone) after removing/clearing photos, and to the capture/camera-toggle buttons when the camera opens/closes
- ARIA live region (`role="status"`, `aria-live="polite"`) announcing additions, removals, reorder moves and camera state
- Semantic thumbnail list (`role="list"` / `role="listitem"`) with aria-labels (`Foto N de M`, `Eliminar foto N`) and decorative icons (`aria-hidden`)
- Native `<button>` elements for camera, capture/cancel and clear actions — keyboard accessible
- Visible focus indicators (`:focus-visible`) on the drop zone, thumbnails and all buttons
- Touch targets ≥ 44×44px (WCAG 2.2 target size) on drag handle, remove buttons and action buttons
- Accessible crop dialog (`role="dialog"`, `aria-modal`, labelled title, keyboard pan/zoom, `Escape` to cancel, focus return to the crop button)
- Color contrast meets WCAG 2.2 AA (borders, placeholder text and action labels)
- `prefers-reduced-motion: reduce` disables transitions

## Development

```bash
npm install
npm run build   # builds the library into dist/
npm test        # runs the unit tests (requires Chrome/Chromium)
```

## Roadmap

**Done**

- ✅ Image compression (`maxWidth`, `maxHeight`, `quality`)
- ✅ Paste from clipboard (Ctrl + V)
- ✅ EXIF orientation correction
- ✅ Image reordering (drag & drop on desktop + long-press touch reorder)
- ✅ Touch targets ≥ 44px on thumbnails, actions and remove buttons
- ✅ Responsive layout — fluid thumbnail grid and action buttons adapt to small screens
- ✅ Camera: switch front/rear, zoom (slider + pinch) and flash (torch)
- ✅ Accessibility (WCAG 2.2): keyboard drop zone, keyboard reorder, focus management, live region, contrast, reduced motion
- ✅ Thumbnail badges (dimensions + file size) with `showBadges` toggle
- ✅ Cropping (aspect-ratio frames, pan/zoom, accessible dialog) with `enableCropping` + `cropAspect`
- ✅ Content projection — custom placeholder and per-thumbnail actions via `ng-template`
- ✅ `maxFiles` counter ("3/5") with auto-eviction of the oldest photos
- ✅ HEIC/HEIF support (iPhone photos) — converted to JPEG, decoder lazy-loaded
- ✅ Concurrent image compression with a concurrency limit (`compressionConcurrency`)
- ✅ Web Worker for heavy re-encoding (non-blocking UI)
- ✅ Per-image metadata + granular events (`photoAdded`, `photoRemoved`, `reordered`, `ready`)
- ✅ Per-format quality (`jpgQuality`, `pngCompression` with built-in PNG encoder)
- ✅ Cancellable processing (`AbortController`) with per-thumbnail retry

**1. Mobile support — highest priority** (an operator using an app from a phone with fingers only)

_Complete — all mobile items shipped._

**2. Accessibility (WCAG 2.2)**

_Complete — all accessibility items shipped._

- ✅ Accessible file picker (focusable drop zone, `role="button"` + keyboard)
- ✅ Keyboard drag-reorder (arrow keys / `Home` / `End`)
- ✅ Focus management and visible focus indicators
- ✅ ARIA live regions for upload feedback
- ✅ Sufficient color contrast (WCAG 2.2 AA)
- ✅ `prefers-reduced-motion` support

**3. Visual & image features** (leverage Angular's strengths for image preview)

_Complete — all visual items shipped._

**4. Processing & API**

- SSR / hydration support verification

**5. Distribution & quality**

- Theme customization
- i18n (multi-language)
- Visual regression tests (Playwright) and accessibility tests (axe-core)

> **Release cadence**: one feature per week after each release.

## License

MIT
