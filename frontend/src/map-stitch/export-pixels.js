import { createCanvas } from './compose.js';
import { featherAlpha, hasFeather } from './geometry.js';

// Limit both the scanline band and each backing canvas independently.
const BAND_BYTES = 4 * 1024 * 1024;
const BLOCK_WIDTH = 4096;

export function bandHeight(width, bytes = BAND_BYTES, maxRows = 128) {
  return Math.max(1, Math.min(maxRows, Math.floor(bytes / (width * 4))));
}

function axisAlpha(length, first, last) {
  const alpha = new Float64Array(length);
  const denominator = Math.max(1, length - 1);
  for (let i = 0; i < length; i++) {
    alpha[i] = featherAlpha(i / denominator * 100, first)
      * featherAlpha((length - 1 - i) / denominator * 100, last);
  }
  return alpha;
}

export function featherProfile(tile) {
  const { width, height, feather } = tile;
  return {
    x: axisAlpha(width, feather.left, feather.right),
    y: axisAlpha(height, feather.top, feather.bottom),
  };
}

/** Yield between groups of bands so progress and cancellation can run. */
export function exportScheduler(signal) {
  let lastYield = performance.now();
  return async () => {
    if (performance.now() - lastYield >= 16) {
      // Yield to the event loop without waiting for a background-tab timer.
      await new Promise(resolve => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => {
          port1.close();
          port2.close();
          resolve();
        };
        port2.postMessage(null);
      });
      lastYield = performance.now();
    }
    signal.throwIfAborted();
  };
}

function resetCanvas(canvas, width, height) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

function drawTileRegion(ctx, tile, x, y, width, height, left, top) {
  if (tile.pixelSized) {
    ctx.drawImage(tile.image, x - tile.left, y - tile.top, width, height, x - left, y - top, width, height);
  } else {
    // Retain the same nearest-neighbour sampling for resized tiles across band boundaries.
    ctx.drawImage(tile.image, tile.left - left, tile.top - top, tile.width, tile.height);
  }
}

export function createBandReader(width, tiles) {
  const canvas = createCanvas(1, 1);
  const scratch = createCanvas(1, 1);
  const prepared = tiles.map(tile => ({
    ...tile,
    profile: hasFeather(tile.feather) ? featherProfile(tile) : null,
    pixelSized: (tile.image.naturalWidth ?? tile.image.width) === tile.width
      && (tile.image.naturalHeight ?? tile.image.height) === tile.height,
  }));

  function read(top, height) {
    const band = new Uint8Array(width * height * 4);
    const candidates = prepared.filter(tile => tile.top < top + height && tile.top + tile.height > top);
    for (let left = 0; left < width; left += BLOCK_WIDTH) {
      const blockWidth = Math.min(BLOCK_WIDTH, width - left);
      const overlapping = candidates.filter(tile => tile.left < left + blockWidth && tile.left + tile.width > left);
      if (!overlapping.length) continue;
      const ctx = resetCanvas(canvas, blockWidth, height);
      for (const tile of overlapping) {
        const x = Math.max(left, tile.left);
        const y = Math.max(top, tile.top);
        const w = Math.min(left + blockWidth, tile.left + tile.width) - x;
        const h = Math.min(top + height, tile.top + tile.height) - y;
        if (w <= 0 || h <= 0) continue;
        const localX = x - tile.left;
        const localY = y - tile.top;
        const mask = tile.profile;
        if (!mask || (mask.x[localX] === 1 && mask.x[localX + w - 1] === 1
          && mask.y[localY] === 1 && mask.y[localY + h - 1] === 1)) {
          drawTileRegion(ctx, tile, x, y, w, h, left, top);
          continue;
        }
        const pixels = resetCanvas(scratch, w, h);
        drawTileRegion(pixels, tile, x, y, w, h, x, y);
        const rgba = pixels.getImageData(0, 0, w, h);
        for (let row = 0; row < h; row++) {
          const vertical = mask.y[localY + row];
          for (let col = 0; col < w; col++) {
            const alpha = vertical * mask.x[localX + col];
            if (alpha === 1) continue;
            const offset = (row * w + col) * 4 + 3;
            rgba.data[offset] = Math.round(rgba.data[offset] * alpha);
          }
        }
        pixels.putImageData(rgba, 0, 0);
        ctx.drawImage(scratch, x - left, y - top);
      }
      const data = ctx.getImageData(0, 0, blockWidth, height).data;
      for (let row = 0; row < height; row++) {
        const offset = row * blockWidth * 4;
        band.set(data.subarray(offset, offset + blockWidth * 4), (row * width + left) * 4);
      }
    }
    return band;
  }

  return {
    read,
    close() { canvas.width = canvas.height = scratch.width = scratch.height = 0; },
  };
}
