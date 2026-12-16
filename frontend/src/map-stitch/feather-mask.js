import { FEATHER_STEP, MAX_FEATHER } from './geometry.js';

/** Match the pixel ramp's sample centres when the source-sized mask scales with the tile. */
function axisMask(direction, first, last, pixels) {
  if (!first && !last) return '';
  const sample = percent => (percent * (pixels - 1) + 50) / pixels;
  const edge = value => {
    const end = Math.min(MAX_FEATHER, value);
    return [sample(Math.max(0, end - FEATHER_STEP)), sample(end)];
  };
  const stops = [];
  if (first) {
    const [start, end] = edge(first);
    stops.push(`transparent ${start}%`, `black ${end}%`);
  }
  if (last) {
    const [start, end] = edge(last);
    stops.push(`black ${100 - end}%`, `transparent ${100 - start}%`);
  }
  return `linear-gradient(${direction}, ${stops.join(', ')})`;
}

export function featherMask(feather, rect) {
  return [
    axisMask('to right', feather.left, feather.right, Math.max(2, Math.round(rect.width))),
    axisMask('to bottom', feather.top, feather.bottom, Math.max(2, Math.round(rect.height))),
  ].filter(Boolean).join(', ');
}
