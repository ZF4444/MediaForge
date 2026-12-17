const LARGE_TILE_PIXELS = 4096 * 4096;
const BITMAP_BUDGET = 1024 * 1024 * 1024;

/** Keep large source rasters resident during band reads, within an export-local budget. */
export async function prepareExportBitmaps(tiles, signal, bitmaps) {
  if (typeof createImageBitmap !== 'function') return;
  const candidates = new Map();
  for (const { image } of tiles) {
    const pixels = image.naturalWidth * image.naturalHeight;
    if (pixels > LARGE_TILE_PIXELS) candidates.set(image, pixels * 4);
  }
  if (candidates.size < 2) return;
  let remaining = BITMAP_BUDGET;
  for (const [image, bytes] of candidates) {
    signal.throwIfAborted();
    if (bytes > remaining) continue;
    try {
      const bitmap = await createImageBitmap(image);
      bitmaps.set(image, bitmap);
      remaining -= bytes;
    } catch (error) {
      // The existing decoded image remains usable if a separate bitmap cannot be allocated.
      console.warn('地图导出无法保留原图位图', error);
    }
  }
  for (const tile of tiles) tile.image = bitmaps.get(tile.image) ?? tile.image;
}
