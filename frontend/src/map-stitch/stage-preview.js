import { canvasToBlob, createCanvas } from './compose.js';

export const STAGE_PREVIEW_LONG_EDGE = 2048;

/** Keep display-only bitmap work serial and release previews when they leave the display set. */
export function createStagePreview() {
  const cache = new Map();
  let pending = [];
  let running;

  async function drain() {
    while (pending.length) {
      const { image, entry } = pending.shift();
      const key = entry.url;
      let cached = cache.get(key);
      if (!cached) {
        const scale = Math.min(1, STAGE_PREVIEW_LONG_EDGE / Math.max(entry.width, entry.height));
        const width = Math.max(1, Math.round(entry.width * scale));
        const height = Math.max(1, Math.round(entry.height * scale));
        let bitmap;
        let canvas;
        try {
          bitmap = await createImageBitmap(entry.blob, { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' });
          canvas = createCanvas(width, height);
          canvas.getContext('2d').drawImage(bitmap, 0, 0);
          const blob = await canvasToBlob(canvas, 'image/webp', 0.92);
          cached = { url: URL.createObjectURL(blob) };
          cache.set(key, cached);
        } catch (error) {
          console.warn('地图预览生成失败', error);
        } finally {
          bitmap?.close();
          if (canvas) canvas.width = canvas.height = 0;
        }
      }
      if (image.isConnected && image.dataset.previewRequest === key && cached) {
        if (image.getAttribute('src') !== cached.url) image.src = cached.url;
      }
      prune();
    }
    running = undefined;
  }

  function prune() {
    for (const [key, item] of cache) {
      if (wanted.has(key)) continue;
      URL.revokeObjectURL(item.url);
      cache.delete(key);
    }
  }

  let wanted = new Set();
  return function update(items) {
    wanted = new Set();
    pending = [];
    for (const { image, entry } of items) {
      const key = entry.url;
      wanted.add(key);
      image.dataset.previewRequest = key;
      const cached = cache.get(key);
      if (cached) {
        if (image.getAttribute('src') !== cached.url) image.src = cached.url;
      } else pending.push({ image, entry });
    }
    prune();
    running ??= Promise.resolve().then(drain);
    return running;
  };
}
