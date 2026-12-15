// Canvas compositing helpers shared by the stage, templates and exports.

import { applyFeatherToPixels, hasFeather } from './geometry.js';

export function createCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

export function canvasToBlob(canvas, type = 'image/png', quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('图片导出失败'))), type, quality);
  });
}

/** Decode a Blob into a loaded entry: { blob, name, url, image, width, height }. */
export function loadImage(blob, name = 'image.png') {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => resolve({ blob, name, url, image, width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败，文件可能已损坏')); };
    image.src = url;
  });
}

export function releaseImage(entry) {
  if (entry?.url) URL.revokeObjectURL(entry.url);
}

/** Draw `image` scaled to width x height with per-edge feathering applied to its alpha. */
export function featheredCanvas(image, width, height, feather) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (!hasFeather(feather)) return canvas;
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
  applyFeatherToPixels(data.data, canvas.width, canvas.height, feather);
  ctx.putImageData(data, 0, 0);
  return canvas;
}

/**
 * Draw the given template layers onto a transparent target-sized canvas and return a PNG blob.
 * `underlay(ctx)` draws first (the expansion layout), so the neighbours' overlap covers it, as in
 * the original page.
 */
export async function renderTemplate(layers, imageFor, width, height, underlay) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  underlay?.(ctx);
  for (const layer of layers) {
    const entry = imageFor(layer.key);
    if (entry) ctx.drawImage(entry.image, layer.offsetX, layer.offsetY, layer.drawWidth, layer.drawHeight);
  }
  return canvasToBlob(canvas);
}

/**
 * Re-encode large references so uploads stay small. PNG stays PNG below the limit; above it
 * the image is converted to high-quality WebP (the model only needs the pixels).
 */
export async function shrinkReference(blob, limitBytes = 20 * 1024 * 1024) {
  if (blob.size <= limitBytes) return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = createCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return canvasToBlob(canvas, 'image/webp', 0.98);
}

/** Style reference image: scaled to 60% and re-encoded as JPG (quality 0.86), as the original page sends it. */
export const STYLE_REFERENCE_SCALE = 0.6;
export const STYLE_REFERENCE_QUALITY = 0.86;
export function styleReferenceBlob(entry) {
  const canvas = createCanvas(entry.width * STYLE_REFERENCE_SCALE, entry.height * STYLE_REFERENCE_SCALE);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(entry.image, 0, 0, canvas.width, canvas.height);
  return canvasToBlob(canvas, 'image/jpeg', STYLE_REFERENCE_QUALITY);
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function safeName(value) {
  return String(value).replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '') || 'tile';
}

export function baseName(name) {
  return String(name || 'map').replace(/\.[^.]+$/, '') || 'map';
}
