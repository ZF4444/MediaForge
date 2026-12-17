import { canvasToBlob, createCanvas } from './compose.js';

/** Keep display-only bitmap work serial and release previews when they leave the display set. */
export function createStagePreview() {
  const cache = new Map();
  let pending = [];
  let running;

  async function drain() {
    while (pending.length) {
      const { image, entry, rect, size, key } = pending.shift();
      let cached = cache.get(key);
      if (!cached) {
        const scale = Math.min(1, size / Math.max(rect.width, rect.height));
        const width = Math.max(1, Math.round(rect.width * scale));
        const height = Math.max(1, Math.round(rect.height * scale));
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
        image.dataset.previewShown = key;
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
    for (const item of items) {
      const { image, entry, rect, size } = item;
      const key = JSON.stringify([entry.url, rect.width, rect.height, size]);
      // Keep the current image available while its replacement is generated.
      if (image.dataset.previewShown) wanted.add(image.dataset.previewShown);
      wanted.add(key);
      image.dataset.previewRequest = key;
      pending.push({ ...item, key });
    }
    for (const item of pending) {
      const cached = cache.get(item.key);
      if (cached) {
        item.image.src = cached.url;
        item.image.dataset.previewShown = item.key;
      }
    }
    prune();
    running ??= Promise.resolve().then(drain);
    return running;
  };
}
