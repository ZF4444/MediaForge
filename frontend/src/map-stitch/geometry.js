// Tile geometry for the map stitch page. All coordinates are in "source image units":
// the centre image is the unit square {x:0, y:0, w:1, h:1} and every other tile is placed
// relative to it. Pixels are derived from the source image size only when drawing/exporting.

export const CENTER_KEY = '0,0';
export const CENTER_TILE = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });
export const MAX_OVERLAP = 0.95;
export const FEATHER_STEP = 5;
export const MAX_FEATHER = 50;
export const SIDES = ['top', 'right', 'bottom', 'left'];
export const EXPAND_SPLITS = [4, 8, 12];

export function tileKey(x, y) {
  const fmt = n => {
    const fixed = Number(n).toFixed(4).replace(/\.?0+$/, '');
    return fixed === '-0' || fixed === '' ? '0' : fixed;
  };
  return `${fmt(x)},${fmt(y)}`;
}

export function keyOf(tile) {
  return tileKey(tile.x, tile.y);
}

function clampOverlap(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_OVERLAP, n));
}

/** Split a span into `count` equally sized segments that overlap by `overlapRatio`. */
export function splitSegments(start, size, count, overlapRatio) {
  if (count <= 1) return [{ start, size }];
  const overlap = clampOverlap(overlapRatio);
  const segmentSize = size / (count - (count - 1) * overlap);
  const step = segmentSize * (1 - overlap);
  return Array.from({ length: count }, (_, i) => ({
    start: i === count - 1 ? start + size - segmentSize : start + i * step,
    size: segmentSize,
  }));
}

/** Empty tiles that can be added around `origin` (up/down/left/right, `split/4` per side). */
export function expansionTilesFrom(origin, split, horizontalOverlap, verticalOverlap) {
  const count = Math.max(1, Math.round(split / 4));
  const h = clampOverlap(horizontalOverlap);
  const v = clampOverlap(verticalOverlap);
  const across = splitSegments(origin.x, origin.w, count, h);
  const down = splitSegments(origin.y, origin.h, count, v);
  const out = [];
  for (const seg of across) {
    out.push({ x: seg.start, y: origin.y - seg.size * (1 - v), w: seg.size, h: seg.size });
    out.push({ x: seg.start, y: origin.y + origin.h - seg.size * v, w: seg.size, h: seg.size });
  }
  for (const seg of down) {
    out.push({ x: origin.x + origin.w - seg.size * h, y: seg.start, w: seg.size, h: seg.size });
    out.push({ x: origin.x - seg.size * (1 - h), y: seg.start, w: seg.size, h: seg.size });
  }
  return out;
}

/** Tiles only grow away from the centre; never back towards an already-passed axis. */
export function isOutwardExpansionTile(origin, target) {
  if (keyOf(origin) === CENTER_KEY) return true;
  if (origin.x > 0 && target.x < origin.x) return false;
  if (origin.x < 0 && target.x > origin.x) return false;
  if (origin.y > 0 && target.y < origin.y) return false;
  if (origin.y < 0 && target.y > origin.y) return false;
  return true;
}

/** Pixel rectangle of a tile for a given source size and stage origin. */
export function tileRect(tile, stage) {
  const left = (tile.x - stage.minX) * stage.unitW;
  const top = (tile.y - stage.minY) * stage.unitH;
  const width = tile.w * stage.unitW;
  const height = tile.h * stage.unitH;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

export function tilesIntersect(a, b, stage) {
  const ar = tileRect(a, stage);
  const br = tileRect(b, stage);
  return ar.left < br.right && ar.right > br.left && ar.top < br.bottom && ar.bottom > br.top;
}

/** Bounding box of tiles in unit coordinates plus its pixel size. */
export function boundsOf(tiles, unitW, unitH) {
  if (!tiles.length) return null;
  const minX = Math.min(...tiles.map(t => t.x));
  const maxX = Math.max(...tiles.map(t => t.x + t.w));
  const minY = Math.min(...tiles.map(t => t.y));
  const maxY = Math.max(...tiles.map(t => t.y + t.h));
  return {
    minX, minY, unitW, unitH,
    width: Math.max(1, Math.round((maxX - minX) * unitW)),
    height: Math.max(1, Math.round((maxY - minY) * unitH)),
  };
}

/**
 * Layers of already-finished neighbours that overlap `target`, positioned relative to the
 * target's top-left corner. Drawing them in order onto a target-sized canvas produces the
 * template image sent to the model as a reference.
 */
export function templateLayers(target, targetKey, tiles, hasImage, stage) {
  const targetRect = tileRect(target, stage);
  const layers = [];
  for (const [key, tile] of Object.entries(tiles)) {
    if (key === targetKey || !hasImage(key)) continue;
    if (!tilesIntersect(target, tile, stage)) continue;
    const rect = tileRect(tile, stage);
    layers.push({
      key,
      offsetX: Math.round(rect.left - targetRect.left),
      offsetY: Math.round(rect.top - targetRect.top),
      drawWidth: Math.max(1, Math.round(rect.width)),
      drawHeight: Math.max(1, Math.round(rect.height)),
    });
  }
  return layers;
}

/**
 * Prioritize blank tiles by the number of sides with usable image references.
 * A corner overlap can supply reference pixels, but does not count as a side
 * unless the two tiles also line up along that side.
 */
export function rankExpansionTiles(tiles, hasImage, canGenerate) {
  const entries = Object.entries(tiles);
  const finished = entries.filter(([key]) => hasImage(key)).map(([, tile]) => tile);
  return entries.flatMap(([key, target]) => {
    if (hasImage(key) || !canGenerate(key)) return [];
    const right = target.x + target.w;
    const bottom = target.y + target.h;
    const sides = new Set();
    let hasReference = false;
    for (const tile of finished) {
      const tileRight = tile.x + tile.w;
      const tileBottom = tile.y + tile.h;
      if (tile.x >= right || tileRight <= target.x || tile.y >= bottom || tileBottom <= target.y) continue;
      hasReference = true;
      const midX = tile.x + tile.w / 2;
      const midY = tile.y + tile.h / 2;
      const linesUpX = (midX > target.x && midX < right)
        || (target.x + target.w / 2 > tile.x && target.x + target.w / 2 < tileRight);
      const linesUpY = (midY > target.y && midY < bottom)
        || (target.y + target.h / 2 > tile.y && target.y + target.h / 2 < tileBottom);
      if (linesUpX && tile.y < target.y) sides.add('top');
      if (linesUpX && tileBottom > bottom) sides.add('bottom');
      if (linesUpY && tile.x < target.x) sides.add('left');
      if (linesUpY && tileRight > right) sides.add('right');
    }
    return hasReference ? [{ key, target, sides: sides.size }] : [];
  }).sort((a, b) => b.sides - a.sides || a.target.y - b.target.y || a.target.x - b.target.x)
    .map(item => item.key);
}

export function normalizeFeather(value) {
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  if (!value || typeof value !== 'object') return out;
  for (const side of SIDES) {
    const n = Number(value[side]);
    out[side] = Number.isFinite(n) ? Math.max(0, Math.min(MAX_FEATHER, Math.round(n / FEATHER_STEP) * FEATHER_STEP)) : 0;
  }
  return out;
}

export function hasFeather(feather) {
  return SIDES.some(side => Number(feather?.[side]) > 0);
}

/** Alpha for a pixel at `distancePct` from an edge whose feather width is `featherPct`. */
export function featherAlpha(distancePct, featherPct) {
  if (featherPct <= 0) return 1;
  const end = Math.max(0, Math.min(MAX_FEATHER, featherPct));
  const start = Math.max(0, end - FEATHER_STEP);
  if (distancePct <= start) return 0;
  if (distancePct >= end) return 1;
  return (distancePct - start) / Math.max(0.0001, end - start);
}

/** Multiply the alpha channel of RGBA `data` by the per-edge feather ramps (in place). */
export function applyFeatherToPixels(data, width, height, feather) {
  const xDen = Math.max(1, width - 1);
  const yDen = Math.max(1, height - 1);
  for (let y = 0; y < height; y++) {
    const yAlpha = featherAlpha((y / yDen) * 100, feather.top) * featherAlpha(((height - 1 - y) / yDen) * 100, feather.bottom);
    for (let x = 0; x < width; x++) {
      const alpha = yAlpha * featherAlpha((x / xDen) * 100, feather.left) * featherAlpha(((width - 1 - x) / xDen) * 100, feather.right);
      const at = (y * width + x) * 4 + 3;
      data[at] = Math.round(data[at] * alpha);
    }
  }
  return data;
}

export const MAX_EXPORT_PIXELS = 128 * 1024 * 1024;
export const MAX_PSD_SIDE = 30000;
export const MAX_SOURCE_PIXELS = 64 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/** The closest standard aspect ratio for a width/height pair (used for the model request). */
const STANDARD_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'];
export function nearestRatio(width, height) {
  const target = width / Math.max(1, height);
  let best = '1:1';
  let bestDiff = Infinity;
  for (const label of STANDARD_RATIOS) {
    const [w, h] = label.split(':').map(Number);
    const diff = Math.abs(Math.log(target / (w / h)));
    if (diff < bestDiff) { best = label; bestDiff = diff; }
  }
  return best;
}

/**
 * Which side a tile belongs to, used for its colour. Tiles on the diagonals follow whichever axis
 * they are further along, so the top-right tile of a ring is "right", not a fifth colour.
 */
export function toneForTile(tile) {
  if (Math.abs(tile.x) >= Math.abs(tile.y) && tile.x !== 0) return tile.x > 0 ? 'right' : 'left';
  if (tile.y !== 0) return tile.y > 0 ? 'bottom' : 'top';
  return 'right';
}

/** Name shown on a tile: the four direct neighbours get a side name, every other tile its offset. */
export function labelForTile(tile) {
  const near = (a, b) => Math.abs(a - b) < 0.0001;
  const unit = near(tile.w, 1) && near(tile.h, 1);
  if (unit && near(tile.x, 0) && tile.y < 0) return '上方';
  if (unit && tile.x > 0 && near(tile.y, 0)) return '右侧';
  if (unit && near(tile.x, 0) && tile.y > 0) return '下方';
  if (unit && tile.x < 0 && near(tile.y, 0)) return '左侧';
  const format = n => (Number.isInteger(n) ? String(Math.abs(n)) : Math.abs(n).toFixed(2));
  const x = tile.x === 0 ? '' : `${tile.x > 0 ? '右' : '左'}${format(tile.x)}`;
  const y = tile.y === 0 ? '' : `${tile.y > 0 ? '下' : '上'}${format(tile.y)}`;
  return [x, y].filter(Boolean).join(' ');
}
