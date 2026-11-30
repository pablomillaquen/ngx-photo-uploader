/**
 * Source code of the compression Web Worker, inlined as a string so the
 * published library ships **no separate worker asset**: consumers' bundlers
 * need no worker configuration, and the component silently falls back to the
 * main thread when Workers are unavailable (CSP, SSR, old browsers).
 *
 * Protocol (correlated by `id`):
 *   → { id, blob, maxWidth, maxHeight, quality, mime, orientation }
 *   ← { id, keep: true }            — nothing to do (within limits, no EXIF)
 *   ← { id, blob }                  — re-encoded result
 *   ← { id, error }                 — decode/encode failed (caller falls back)
 */
export const COMPRESSION_WORKER_SOURCE = `'use strict';
self.onmessage = async function (event) {
  var msg = event.data;
  try {
    var bitmap = await createImageBitmap(msg.blob, { imageOrientation: 'from-image' });
    var width = bitmap.width;
    var height = bitmap.height;
    var maxWidth = msg.maxWidth != null ? msg.maxWidth : width;
    var maxHeight = msg.maxHeight != null ? msg.maxHeight : height;
    var scale = Math.min(1, maxWidth / width, maxHeight / height);
    if (scale >= 1 && msg.orientation <= 1) {
      bitmap.close();
      self.postMessage({ id: msg.id, keep: true });
      return;
    }
    var outWidth = Math.max(1, Math.round(width * scale));
    var outHeight = Math.max(1, Math.round(height * scale));
    var canvas = new OffscreenCanvas(outWidth, outHeight);
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      self.postMessage({ id: msg.id, keep: true });
      return;
    }
    ctx.drawImage(bitmap, 0, 0, outWidth, outHeight);
    bitmap.close();
    var out = await canvas.convertToBlob({ type: msg.mime, quality: msg.quality });
    self.postMessage({ id: msg.id, blob: out });
  } catch (err) {
    self.postMessage({ id: msg.id, error: String(err) });
  }
};
`;
