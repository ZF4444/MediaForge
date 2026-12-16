// Project persistence for the map stitch page. Projects live in the browser only:
//  * IndexedDB keeps the current project (images as Blobs) so a refresh restores it.
//  * A state ZIP (map_stitch_state.json + images/) is the explicit save/restore format.
// API keys never exist on this page, so nothing sensitive can end up in either place.

import { CENTER_KEY, normalizeFeather } from './geometry.js';
import { createZip, readZip, bytesToText } from './zip.js';
import { LAYERS, LAYER_LABELS } from './layers.js';

export { LAYERS, LAYER_LABELS };

export const STATE_VERSION = 2;
export const STATE_FORMAT = 'mediaforge-map-stitch-state';
// Archives written by the reference implementation are accepted on import.
const LEGACY_FORMATS = new Set(['pixelwork-map-stitch-state', STATE_FORMAT]);
export const MANIFEST_NAME = 'map_stitch_state.json';

const DB_NAME = 'mediaforge-map-stitch';
const STORE = 'projects';
const CURRENT = 'current';
// Light settings (feathers, view, selection …) live in their own small record. Changing a feather
// then rewrites a few hundred bytes instead of the whole image archive.
const SETTINGS = 'settings';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('当前浏览器不支持本地缓存')); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, run) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const cache = {
  read: () => withStore('readonly', store => store.get(CURRENT)),
  /** Write the image archive; the light settings saved with it are cleared so they cannot be stale. */
  write: blob => withStore('readwrite', store => { store.delete(SETTINGS); return store.put(blob, CURRENT); }),
  readSettings: () => withStore('readonly', store => store.get(SETTINGS)),
  writeSettings: settings => withStore('readwrite', store => store.put(settings, SETTINGS)),
  clear: () => withStore('readwrite', store => { store.delete(SETTINGS); return store.delete(CURRENT); }),
  async size() {
    const blob = await this.read();
    return blob ? blob.size : 0;
  },
};

/** The part of a project that is not an image: what a feather click or a view change touches. */
export function lightSettings(state) {
  return {
    tileFeathers: state.feathers,
    tileStackOrder: state.stackOrder,
    activeLayer: state.activeLayer,
    selectedKey: state.selectedKey,
    horizontalOverlapPercent: state.horizontalOverlapPercent,
    verticalOverlapPercent: state.verticalOverlapPercent,
    expandSplit: state.expandSplit,
    pan: state.pan,
    zoom: state.zoom,
    hidePreviewBorders: state.hidePreviewBorders,
    hiddenPreviewTiles: state.hiddenPreviewTiles,
    perspective: state.perspective,
  };
}

/**
 * Overlay saved light settings on a project read from the image archive. The values go through the
 * same cleaning as a state ZIP, so a damaged record cannot put the page into an invalid state.
 */
export function mergeLightSettings(project, settings) {
  if (!settings || typeof settings !== 'object') return project;
  const clean = cleanSettings(settings);
  return { ...project, ...clean };
}

function extensionFor(blob) {
  if (blob.type === 'image/jpeg') return '.jpg';
  if (blob.type === 'image/webp') return '.webp';
  return '.png';
}

/**
 * state: {
 *   source: {blob,name}|null, tiles: {key:{x,y,w,h}}, tileImages: {key:{blob,name}},
 *   layerImages: {layer:{key:{blob,name}}}, feathers, view and settings fields
 * }
 */
export async function packProject(state) {
  const entries = [];
  const used = new Set();
  const pathFor = (prefix, key, image) => {
    const base = `${prefix}_${String(key).replace(/[^0-9a-z.-]+/gi, '_')}`;
    let name = `images/${base}${extensionFor(image.blob)}`;
    for (let i = 1; used.has(name); i++) name = `images/${base}_${i}${extensionFor(image.blob)}`;
    used.add(name);
    entries.push({ name, data: image.blob });
    return name;
  };
  const describe = (prefix, key, image, extra = {}) => ({
    fileName: image.name || `${prefix}.png`,
    type: image.blob.type || 'image/png',
    size: image.blob.size,
    width: image.width,
    height: image.height,
    path: pathFor(prefix, key, image),
    ...extra,
  });

  const manifest = {
    format: STATE_FORMAT,
    version: STATE_VERSION,
    savedAt: new Date().toISOString(),
    source: state.source ? describe('source', 'source', state.source) : null,
    tiles: state.tiles,
    tileUploads: Object.fromEntries(Object.entries(state.tileImages).map(([key, image]) => [key, describe('tile', key, image)])),
    layerUploads: Object.fromEntries(Object.entries(state.layerImages).map(([layer, items]) => [
      layer, Object.fromEntries(Object.entries(items).map(([key, image]) => [key, describe(layer, key, image)])),
    ])),
    tileFeathers: state.feathers,
    tileStackOrder: state.stackOrder,
    activeLayer: state.activeLayer,
    selectedKey: state.selectedKey,
    horizontalOverlapPercent: state.horizontalOverlapPercent,
    verticalOverlapPercent: state.verticalOverlapPercent,
    expandSplit: state.expandSplit,
    pan: state.pan,
    zoom: state.zoom,
    hidePreviewBorders: state.hidePreviewBorders,
    hiddenPreviewTiles: state.hiddenPreviewTiles,
    perspective: state.perspective,
  };
  entries.unshift({ name: MANIFEST_NAME, data: JSON.stringify(manifest, null, 2) });
  return createZip(entries);
}

const finite = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

function cleanTile(value) {
  if (!value || typeof value !== 'object') return null;
  const tile = { x: finite(value.x, NaN), y: finite(value.y, NaN), w: finite(value.w, 1), h: finite(value.h, 1) };
  return Number.isFinite(tile.x) && Number.isFinite(tile.y) && tile.w > 0 && tile.h > 0 ? tile : null;
}

/**
 * Parse a state ZIP. Returns plain data (blobs and metadata), leaving image decoding to the caller.
 * Throws a readable error for unsupported versions or damaged archives.
 */
export async function unpackProject(blob) {
  const files = await readZip(blob);
  const rawManifest = files.get(MANIFEST_NAME);
  if (!rawManifest) throw new Error(`不是有效的地图扩展状态文件：缺少 ${MANIFEST_NAME}`);
  let manifest;
  try { manifest = JSON.parse(bytesToText(rawManifest)); } catch { throw new Error('状态文件已损坏：无法解析 JSON'); }
  if (manifest.format && !LEGACY_FORMATS.has(manifest.format)) throw new Error('这不是地图扩展状态文件');
  const version = Number(manifest.version);
  if (!Number.isFinite(version) || version < 1 || version > STATE_VERSION) {
    throw new Error(`状态文件版本 ${manifest.version ?? '未知'} 与当前版本不兼容（支持到 v${STATE_VERSION}）`);
  }
  const image = meta => {
    if (!meta?.path) throw new Error('状态文件中的图片引用无效');
    const bytes = files.get(meta.path);
    if (!bytes) throw new Error(`状态文件缺少图片：${meta.path}`);
    return { blob: new Blob([bytes], { type: meta.type || 'image/png' }), name: meta.fileName || meta.path.split('/').pop() };
  };
  const tiles = {};
  for (const [key, value] of Object.entries(manifest.tiles || {})) {
    const tile = cleanTile(value);
    if (tile) tiles[key] = tile;
  }
  const layerImages = {};
  for (const [layer, items] of Object.entries(manifest.layerUploads || {})) {
    if (!LAYERS.includes(layer) || layer === 'overall') continue;
    layerImages[layer] = Object.fromEntries(Object.entries(items || {}).map(([key, meta]) => [key, image(meta)]));
  }
  return {
    source: manifest.source ? image(manifest.source) : null,
    tiles,
    tileImages: Object.fromEntries(Object.entries(manifest.tileUploads || {}).map(([key, meta]) => [key, image(meta)])),
    layerImages,
    ...cleanSettings(manifest),
  };
}

/** The non-image fields of a manifest (or of the light cache record), cleaned to valid values. */
function cleanSettings(manifest) {
  return {
    feathers: Object.fromEntries(Object.entries(manifest.tileFeathers || {}).map(([key, value]) => [key, normalizeFeather(value)])),
    // Reconciled with the tiles that really exist when the project is applied (normalizeStackOrder).
    stackOrder: Array.isArray(manifest.tileStackOrder) ? manifest.tileStackOrder.filter(key => typeof key === 'string') : [],
    activeLayer: LAYERS.includes(manifest.activeLayer) ? manifest.activeLayer : 'overall',
    selectedKey: typeof manifest.selectedKey === 'string' ? manifest.selectedKey : CENTER_KEY,
    horizontalOverlapPercent: Math.max(0, Math.min(95, finite(manifest.horizontalOverlapPercent, 15))),
    verticalOverlapPercent: Math.max(0, Math.min(95, finite(manifest.verticalOverlapPercent, 15))),
    expandSplit: [4, 8, 12].includes(Number(manifest.expandSplit)) ? Number(manifest.expandSplit) : 4,
    pan: { x: finite(manifest.pan?.x, 0), y: finite(manifest.pan?.y, 0) },
    zoom: Math.max(0.05, Math.min(8, finite(manifest.zoom, 1))),
    hidePreviewBorders: Boolean(manifest.hidePreviewBorders),
    hiddenPreviewTiles: manifest.hiddenPreviewTiles && typeof manifest.hiddenPreviewTiles === 'object' ? manifest.hiddenPreviewTiles : {},
    perspective: ['topdown', 'isometric', 'side'].includes(manifest.perspective) ? manifest.perspective : null,
  };
}
