import { createIcons, icons } from 'lucide';
import '@tailwindcss/browser';
import 'virtual:mediaforge-theme';
import '../styles/fonts.css';
import '../pages/map-stitch/page.css';
import { confirmDialog, showToast } from '../components/wf-feedback.js';
import {
  CENTER_KEY, CENTER_TILE, FEATHER_STEP, MAX_FEATHER, MAX_EXPORT_PIXELS, MAX_SOURCE_BYTES, MAX_SOURCE_PIXELS,
  boundsOf, expansionTilesFrom, isOutwardExpansionTile, keyOf, labelForTile, nearestRatio, normalizeFeather, hasFeather, templateLayers, tileRect, toneForTile,
} from './geometry.js';
import {
  baseName, canvasToBlob, createCanvas, downloadBlob, featheredCanvas, loadImage, releaseImage, renderTemplate, safeName, shrinkReference, styleReferenceBlob,
} from './compose.js';
import { layeredPsdBlob } from './psd.js';
import { createZip } from './zip.js';
import { cache, lightSettings, mergeLightSettings, packProject, unpackProject } from './project.js';
import {
  CUSTOM_LAYER_COUNT, DEFAULT_LAYER_PROMPTS, DERIVED_LAYERS, LAYERING_PRESETS, LAYERS, LAYER_LABELS, LAYER_SHORT, PRESET_HINTS, PRESET_LAYERS, layerGenerationPlan, layerGenerationPrompt, layeringPlan, loadPromptSettings, savePromptSettings,
} from './layers.js';
import {
  ASPECT_RATIOS, DEFAULT_RATIO, EXPAND_PROMPT, GenerationAborted, MAX_ART_STYLE_LENGTH, MAX_STYLE_REFERENCES, PERSPECTIVES, aspectOf, basePrompt, expandPrompt, fetchResult,
  fetchResults, generateImage, loadImageModels, releaseReferences, releaseResult, tilePrompt, uploadReference,
} from './generation.js';
import { flush as flushCleanup } from './cleanup.js';
import { createLayoutEditor } from './layout-editor.js';
import { drawLayout, layoutPrompt, layoutSize } from './layout-model.js';
import { initRanges, paintRange } from './range.js';

const $ = id => document.getElementById(id);
const refreshIcons = (root = document) => createIcons({ icons, root });
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 8;
const MEMORY_WARN_MB = 1024;
const AUTOSAVE_DELAY = 1500;

// ---------------------------------------------------------------- state
const state = {
  source: null,            // loaded image entry for the centre tile
  tiles: {},               // key -> {x,y,w,h} for every non-centre tile frame
  tileImages: {},          // key -> loaded entry (finished overall-layer image)
  layerImages: {},         // layer -> key -> loaded entry
  feathers: {},            // key -> {top,right,bottom,left} in percent
  activeLayer: 'overall',
  overlay: false,          // "叠加显示": every layer stacked on the canvas (display only)
  selectedKey: CENTER_KEY,
  hOverlap: 15,
  vOverlap: 15,
  split: 4,
  pan: { x: 0, y: 0 },
  zoom: 1,
  hideBorders: false,
  hideCards: false,
  hiddenTiles: {},
  perspective: 'topdown',
  batch: 4,                // "同时生成": tiles generated at once (4 or 8)
};
// Prompts from the settings dialog, kept in localStorage (not in the state ZIP).
const prompts = loadPromptSettings({ expand: EXPAND_PROMPT });

const runtime = {
  models: [],
  providerId: '',
  modelId: '',
  busy: new Set(),         // "layer:key" currently generating
  auto: { running: false, stop: false },
  controller: new AbortController(),
  dirty: false,
  imagesDirty: false,      // the cached image archive is out of date (settings alone are not enough)
  restoring: false,
  saveTimer: 0,
  taskStatus: new Map(),   // busy id -> queue status text
  layering: new Set(),     // tiles with a custom layering run in progress
  session: 0,              // bumped whenever the project is replaced; a dialog opened earlier is then stale
};

// ---------------------------------------------------------------- helpers
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const toast = (message, kind = 'info') => showToast(message, { kind });
const errorText = error => (error && error.message) || String(error || '操作失败');

function setLeaveGuard(active) {
  try { window.parent.postMessage({ type: 'page-guard', page: 'map-stitch', active: !!active }, '*'); } catch { /* standalone */ }
}

function markDirty() {
  if (runtime.restoring) return;
  runtime.dirty = true;
  runtime.imagesDirty = true;
  setLeaveGuard(!!state.source);
  clearTimeout(runtime.saveTimer);
  runtime.saveTimer = setTimeout(autosave, AUTOSAVE_DELAY);
}

/**
 * For changes that touch no image (feathers, view, selection, layer tabs): the local cache only
 * rewrites its small settings record instead of repacking every image, which took a second or more
 * on a 4K project and stalled the page after each feather click.
 */
function markSettingsDirty() {
  if (runtime.restoring) return;
  runtime.dirty = true;
  setLeaveGuard(!!state.source);
  clearTimeout(runtime.saveTimer);
  runtime.saveTimer = setTimeout(autosave, AUTOSAVE_DELAY);
}

const allTiles = () => ({ [CENTER_KEY]: CENTER_TILE, ...state.tiles });
const tileOf = key => (key === CENTER_KEY ? CENTER_TILE : state.tiles[key]);

/** Finished image of a tile for a layer. The overall layer of the centre is the source image. */
function imageFor(key, layer = state.activeLayer) {
  if (layer === 'overall') return key === CENTER_KEY ? state.source : state.tileImages[key] || null;
  return state.layerImages[layer]?.[key] || null;
}
const overallFor = key => imageFor(key, 'overall');
const hasOverall = key => Boolean(overallFor(key));
const featherFor = key => state.feathers[key] || normalizeFeather();

function stageInfo() {
  if (!state.source) return null;
  const tiles = Object.values(allTiles());
  const bounds = boundsOf(tiles, state.source.width, state.source.height);
  return { minX: bounds.minX, minY: bounds.minY, unitW: state.source.width, unitH: state.source.height, width: bounds.width, height: bounds.height };
}

function memoryMb() {
  let bytes = 0;
  const add = entry => { if (entry) bytes += entry.width * entry.height * 4; };
  add(state.source);
  Object.values(state.tileImages).forEach(add);
  Object.values(state.layerImages).forEach(items => Object.values(items).forEach(add));
  return Math.round(bytes / 1024 / 1024);
}

// ---------------------------------------------------------------- rendering
const stageEl = $('stage');
const viewportEl = $('viewport');
const MEMORY_LIMIT_MB = MEMORY_WARN_MB;

function applyTransform() {
  stageEl.style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})`;
  stageEl.style.setProperty('--ms-zoom', String(state.zoom));
}

const layersBusy = key => runtime.busy.has(`layers:${key}`) || runtime.layering.has(key);
const isBusy = key => runtime.busy.has(`overall:${key}`) || layersBusy(key);
const busyText = key => runtime.taskStatus.get(`layers:${key}`) || runtime.taskStatus.get(`overall:${key}`) || '';

/** Cross-shaped feather controls: left click raises a side by 5%, right click lowers it. */
function featherControls(key) {
  const feather = featherFor(key);
  const k = escapeHtml(key);
  const btn = (side, arrow) =>
    `<button type="button" class="ms-feather-btn ms-feather-${side}" data-ms-feather="${side}" data-ms-key="${k}" title="左键增加羽化，右键减少羽化">${arrow} ${feather[side]}%</button>`;
  const hidden = Boolean(state.hiddenTiles[key]);
  return `<div class="ms-feather">
    ${btn('top', '↑')}${btn('left', '←')}
    <div class="ms-feather-mid">
      <button type="button" class="ms-feather-eye" data-ms-action="toggle-tile-image" data-ms-key="${k}" title="${hidden ? '显示图片' : '隐藏图片'}">${hidden ? '显示图片' : '隐藏图片'}</button>
      <button type="button" class="ms-feather-borders" data-ms-action="toggle-borders" aria-pressed="${state.hideBorders}">不显示边框</button>
    </div>
    ${btn('right', '→')}${btn('bottom', '↓')}
  </div>`;
}

/**
 * Card shown on the selected tile. The centre image uses the same card: its overall layer is the
 * imported map, so it has no upload/download/generate/unload there, only 扩展 and 自定义分层.
 */
function actionsHtml(key) {
  const k = escapeHtml(key);
  const busy = isBusy(key);
  const done = hasOverall(key);
  const center = key === CENTER_KEY;
  const btn = (action, label, { primary = false, disabled = false, danger = false } = {}) =>
    `<button type="button" class="ms-act-btn${primary ? ' is-primary' : ''}${danger ? ' is-danger' : ''}" data-ms-action="${action}" data-ms-key="${k}" ${disabled ? 'disabled' : ''}>${label}</button>`;
  const centerRows = [btn('tile-expand', '扩展'), btn('tile-layering', '自定义分层', { disabled: busy })];
  const rows = state.activeLayer === 'overall' && center ? centerRows : state.activeLayer === 'overall'
    ? [
      btn('tile-upload', '上传', { disabled: busy }),
      btn('tile-template', '下载', { primary: true, disabled: busy }),
      btn('tile-generate', busy ? '生成中…' : 'API生成', { disabled: busy }),
      ...(done
        ? [btn('tile-expand', '扩展'), btn('tile-layering', '自定义分层', { disabled: busy }), btn('tile-remove', '卸载图片', { danger: true })]
        : [btn('tile-delete', '删除空框', { danger: true })]),
    ]
    : layerButtons(key, btn);
  // The centre image is never feathered: it is the reference every other tile blends into.
  const feather = done && !center && state.activeLayer === 'overall' ? featherControls(key) : '';
  return `<div class="ms-tile-actions${feather ? ' is-wide' : ''}" data-ms-card>${rows.join('')}${feather}</div>`;
}

/**
 * Buttons for a derived layer (地表 / 蒙版 / 其他层): upload, download and unload that layer, and
 * 「分层生成」, which produces 地表、蒙版 and the 其他层 with a prompt in one request.
 */
function layerButtons(key, btn) {
  const layer = state.activeLayer;
  const short = LAYER_SHORT[layer];
  const has = Boolean(imageFor(key, layer));
  const busy = layersBusy(key);
  return [
    btn('tile-upload', `上传${short}`, { disabled: busy }),
    ...(has ? [btn('tile-layer-download', `下载${short}`)] : []),
    btn('tile-generate-layers', busy ? '生成中…' : '分层生成', { primary: true, disabled: busy || !hasOverall(key) }),
    ...(has ? [btn('tile-layer-remove', `卸载${short}`, { danger: true, disabled: busy })] : []),
  ];
}

/** Card shown on an unselected tile: its name and a prompt to open its actions. */
function labelHtml(key, tile) {
  const center = key === CENTER_KEY;
  const done = hasOverall(key);
  const status = busyText(key);
  const hint = center ? '可扩展或生成分层' : done ? '已上传，可扩展或生成分层' : '上传或下载透明模板';
  const action = status ? `<span class="ms-busy-text">${escapeHtml(status)}</span>` : `<strong>${done ? '点击操作' : '点击激活'}</strong>`;
  return `<span class="ms-tile-label">${center ? '主图' : escapeHtml(labelForTile(tile))}${action}<small>${hint}</small></span>`;
}

function render() {
  const info = stageInfo();
  $('emptyHint').classList.toggle('hidden', Boolean(info));
  $('importLabel').textContent = info ? '重新导入图片' : '导入图片';
  document.querySelectorAll('[data-ms-need="source"]').forEach(el => { el.disabled = !info; });
  viewportEl.classList.toggle('ms-hide-borders', state.hideBorders);
  $('bordersBtn').innerHTML = state.hideBorders ? '显示<br>边框' : '隐藏<br>边框';
  $('cardsLabel').textContent = state.hideCards ? '显示卡片' : '隐藏卡片';
  // The eye button and the right-hand "隐藏卡片" button are one switch, as on the original page.
  const eye = $('eyeBtn');
  const eyeText = state.hideCards ? '显示全部卡片' : '隐藏全部卡片';
  eye.setAttribute('aria-pressed', String(state.hideCards));
  eye.title = eyeText;
  eye.setAttribute('aria-label', eyeText);
  const eyeIcon = `<i data-lucide="${state.hideCards ? 'eye' : 'eye-off'}" class="w-4 h-4"></i>`;
  eye.innerHTML = eyeIcon;
  refreshIcons(eye);
  const cardsBtn = $('cardsBtn');
  cardsBtn.setAttribute('aria-pressed', String(state.hideCards));
  cardsBtn.title = eyeText;
  cardsBtn.firstElementChild.outerHTML = eyeIcon;
  refreshIcons(cardsBtn);
  renderLayerTabs();
  const layerAll = $('layerAllBtn');
  layerAll.classList.toggle('hidden', !info || state.activeLayer === 'overall');
  layerAll.textContent = '全部分层生成';
  if (!info) {
    stageEl.innerHTML = '';
    stageEl.style.width = '0px';
    stageEl.style.height = '0px';
    updateStats();
    return;
  }
  stageEl.style.width = `${info.width}px`;
  stageEl.style.height = `${info.height}px`;
  const parts = state.overlay ? [overlayHtml(info)] : [];
  // The selected tile is drawn last so its card is never covered by a neighbour.
  const entries = Object.entries(allTiles()).sort(([a], [b]) => (a === state.selectedKey) - (b === state.selectedKey));
  for (const [key, tile] of entries) {
    const rect = tileRect(tile, info);
    const entry = state.overlay ? overallFor(key) : imageFor(key);
    const selected = key === state.selectedKey;
    const center = key === CENTER_KEY;
    // In 叠加显示 a tile with any layer is a transparent frame above the preview; an empty tile stays below it.
    const layered = state.overlay && LAYERS.some(layer => imageFor(key, layer));
    const classes = ['ms-tile', center ? 'is-center' : `tone-${toneForTile(tile)}`, entry || layered ? '' : 'is-empty', selected ? 'is-selected' : '',
      layered ? 'is-overlay-frame' : '', state.hiddenTiles[key] ? 'is-hidden' : '', isBusy(key) ? 'is-busy' : ''].filter(Boolean).join(' ');
    const feather = featherFor(key);
    let image = '';
    // In 叠加显示 the images are drawn by the preview layer instead (see overlayHtml).
    if (entry && !state.overlay) {
      const src = state.activeLayer === 'overall' && !center && hasFeather(feather) ? featheredUrl(key, entry, rect, feather) : entry.url;
      image = `<img class="ms-tile-img" data-ms-layer-img="${state.activeLayer}" src="${src}" alt="" draggable="false">`;
    }
    let overlay = '';
    if (!state.hideCards) {
      overlay = selected ? actionsHtml(key) : labelHtml(key, tile);
    }
    parts.push(`<div class="${classes}" data-ms-tile="${escapeHtml(key)}" style="left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px"><div class="ms-tile-clip">${image}</div>${overlay}</div>`);
  }
  stageEl.innerHTML = parts.join('');
  applyTransform();
  updateStats();
}

/**
 * 叠加显示, as on the original page: one full-stage container per layer, bottom to top 整体 → 地表
 * → 蒙版 → 其他层1 → 其他层2, each holding that layer of every tile at the tile's position. So the
 * overall images of all tiles lie under every derived layer, and an overlapping neighbour's overall
 * image can no longer cover another tile's mask. Within a layer tiles keep the canvas order (the
 * centre on top). Every layer is feathered like the overall image; hidden tiles are left out. The
 * preview ignores the mouse, so clicks still reach the tiles above it.
 */
function overlayHtml(info) {
  const tiles = Object.entries(allTiles()).sort(([a], [b]) => (a === CENTER_KEY) - (b === CENTER_KEY));
  const layers = LAYERS.map(layer => {
    const items = tiles.map(([key, tile]) => {
      const item = imageFor(key, layer);
      if (!item || state.hiddenTiles[key]) return '';
      const rect = tileRect(tile, info);
      const feather = featherFor(key);
      const src = key !== CENTER_KEY && hasFeather(feather) ? featheredUrl(key, item, rect, feather, layer) : item.url;
      return `<img class="ms-overlay-tile" data-ms-overlay-tile="${escapeHtml(key)}" src="${src}" alt="" draggable="false" style="left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px">`;
    }).join('');
    return `<div class="ms-overlay-layer" data-ms-overlay-layer="${layer}">${items}</div>`;
  }).join('');
  return `<div class="ms-overlay" aria-label="全图层叠加预览">${layers}</div>`;
}

// Feathered previews, one entry per tile and layer:
//   { id, url }          the preview for the parameters `id` is ready (a blob URL)
//   { id, url, ready }   `ready` false: `id` is being rendered; `url` (if any) is the previous result
// Rendering used to be synchronous (draw, read pixels, toDataURL) and froze the page for about a
// second per click on a 4K tile. Now a click only records the new parameters and returns; the pixels
// are computed in the next task and the PNG is encoded off the main thread by toBlob. Until then the
// tile keeps showing its previous preview (or the plain image), and the finished blob is swapped into
// the <img> in place. A newer click makes the older job skip its work.
const featherCache = new Map();
function featheredUrl(key, entry, rect, feather, layer = 'overall') {
  const id = `${entry.url}|${Math.round(rect.width)}|${Math.round(rect.height)}|${feather.top}|${feather.right}|${feather.bottom}|${feather.left}`;
  const cacheKey = `${layer}|${key}`;
  const cached = featherCache.get(cacheKey);
  if (cached?.id === id) return cached.url || entry.url;
  // Only a preview of the same source image is a fair stand-in; after a replaced image show the plain one.
  const stand = cached?.url && cached.sourceUrl === entry.url ? cached.url : '';
  featherCache.set(cacheKey, { id, url: stand, sourceUrl: entry.url, ready: false });
  renderFeatherPreview(cacheKey, id, entry, rect, feather);
  return stand || entry.url;
}

function renderFeatherPreview(cacheKey, id, entry, rect, feather) {
  const session = runtime.session;
  const stale = () => featherCache.get(cacheKey)?.id !== id || session !== runtime.session;
  // setTimeout 0: the click handler and the first paint finish before the pixel work starts.
  setTimeout(() => {
    if (stale()) return;
    const canvas = featheredCanvas(entry.image, rect.width, rect.height, feather);
    canvas.toBlob(blob => {
      canvas.width = canvas.height = 0;
      if (!blob || stale()) return;
      const previous = featherCache.get(cacheKey);
      if (previous.url && previous.url !== entry.url) URL.revokeObjectURL(previous.url);
      featherCache.set(cacheKey, { id, url: URL.createObjectURL(blob), sourceUrl: entry.url, ready: true });
      applyFeatherPreview(cacheKey);
    }, 'image/png');
  }, 0);
}

/** Swap a finished preview into the <img> that shows it, without re-rendering the whole stage. */
function applyFeatherPreview(cacheKey) {
  const [layer, key] = cacheKey.split('|');
  const url = featherCache.get(cacheKey)?.url;
  if (!url) return;
  const selector = state.overlay
    ? `[data-ms-overlay-layer="${layer}"] [data-ms-overlay-tile="${CSS.escape(key)}"]`
    : state.activeLayer === layer ? `[data-ms-tile="${CSS.escape(key)}"] .ms-tile-img` : '';
  const img = selector && stageEl.querySelector(selector);
  if (img) img.src = url;
}
/** Drop every cached feathered image of a tile (all layers). */
function forgetFeather(key) {
  for (const cacheKey of [...featherCache.keys()]) {
    if (!cacheKey.endsWith(`|${key}`)) continue;
    const item = featherCache.get(cacheKey);
    if (item?.url) URL.revokeObjectURL(item.url);
    featherCache.delete(cacheKey);
  }
}

/** 当前图层: 整体 / 地表 / 蒙版 on the first row, 其他层1 / 其他层2 and 叠加显示 on the second. */
function renderLayerTabs() {
  const tab = layer => `<button type="button" class="ms-layer-tab" data-ms-action="set-layer" data-ms-layer="${layer}" aria-pressed="${state.activeLayer === layer}">${LAYER_LABELS[layer]}</button>`;
  $('layerTabs').innerHTML = `<div class="ms-layer-row">${['overall', 'surface', 'object'].map(tab).join('')}</div>`
    + `<div class="ms-layer-row">${['other1', 'other2'].map(tab).join('')}</div>`
    // The column is narrow, so the overlay switch takes its own row instead of squeezing the other-layer tabs.
    + `<button type="button" class="ms-layer-tab ms-overlay-btn" data-ms-action="toggle-overlay" aria-pressed="${state.overlay}" title="叠加预览所有图层">叠加显示</button>`;
}

function imageCount() {

  let count = 0;
  for (const key of Object.keys(allTiles())) if (hasOverall(key)) count++;
  Object.values(state.layerImages).forEach(items => { count += Object.keys(items).length; });
  return count;
}

function updateStats() {
  $('statTiles').textContent = `${imageCount()} 张`;
  const mem = memoryMb();
  $('statMemory').textContent = `${mem} MB`;
  $('memoryCard').classList.toggle('is-warning', mem > MEMORY_LIMIT_MB);

  $('memoryCard').title = mem > MEMORY_LIMIT_MB ? `已超过内存保护上限 ${MEMORY_LIMIT_MB} MB，自动扩图会暂停` : '';
}

/** Status pill at the bottom: how many tiles are generating, with a cancel button. */
function updateTaskInfo() {
  const total = runtime.busy.size;
  const bar = $('genStatus');
  bar.classList.toggle('hidden', !total && !runtime.auto.running);
  $('genStatusText').textContent = total ? `正在生成 ${total} 块` : '自动扩图中';
  $('autoLabel').textContent = runtime.auto.running ? '停止自动扩图' : '全自动扩图';
  $('autoBtn').disabled = !state.source;
}

function fitView() {
  const info = stageInfo();
  if (!info) return;
  const box = viewportEl.getBoundingClientRect();
  // Leave room for the right-hand button column.
  const zoom = clamp(Math.min((box.width - 280) / info.width, (box.height - 160) / info.height), MIN_ZOOM, MAX_ZOOM);
  state.zoom = zoom;
  state.pan = { x: (box.width - 160 - info.width * zoom) / 2, y: (box.height - info.height * zoom) / 2 };
  applyTransform();
}

function zoomAt(factor, cx, cy) {
  const next = clamp(state.zoom * factor, MIN_ZOOM, MAX_ZOOM);
  const ratio = next / state.zoom;
  state.pan = { x: cx - (cx - state.pan.x) * ratio, y: cy - (cy - state.pan.y) * ratio };
  state.zoom = next;
  applyTransform();
}

// ---------------------------------------------------------------- source/tile management
function validateImageFile(file) {
  if (!file) return '请选择图片文件';
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return '仅支持 PNG、JPG、WebP 图片';
  if (file.size > MAX_SOURCE_BYTES) return `图片不能超过 ${MAX_SOURCE_BYTES / 1024 / 1024}MB`;
  return '';
}

async function decodeChecked(blob, name) {
  const entry = await loadImage(blob, name);
  if (entry.width * entry.height > MAX_SOURCE_PIXELS) {
    releaseImage(entry);
    throw new Error('图片像素超过 6400 万，请缩小后导入');
  }
  return entry;
}

function clearImages() {
  releaseImage(state.source);
  Object.values(state.tileImages).forEach(releaseImage);
  Object.values(state.layerImages).forEach(items => Object.values(items).forEach(releaseImage));
  featherCache.forEach(item => { if (item.url) URL.revokeObjectURL(item.url); });
  featherCache.clear();
}

function resetState() {
  runtime.session++;
  clearImages();
  Object.assign(state, {
    source: null, tiles: {}, tileImages: {}, layerImages: {}, feathers: {}, activeLayer: 'overall', selectedKey: CENTER_KEY,
    pan: { x: 0, y: 0 }, zoom: 1, hiddenTiles: {},
  });
}

async function setSource(blob, name) {
  const entry = await decodeChecked(blob, name);
  resetState();
  state.source = entry;
  runtime.controller.abort();
  runtime.controller = new AbortController();
  // The four neighbours appear straight away; nothing needs to be clicked to start expanding.
  expandFrom(CENTER_KEY);
  state.selectedKey = '';
  render();
  fitView();
  markDirty();
}

async function importSource(file) {
  const problem = validateImageFile(file);
  if (problem) { toast(problem, 'error'); return; }
  if (state.source && !(await confirmReplace('导入新地图会替换当前项目。'))) return;
  try { await setSource(file, file.name); toast('地图已导入', 'success'); } catch (error) { toast(errorText(error), 'error'); }
}

async function confirmReplace(message) {
  const result = await confirmDialog({ title: '替换当前项目？', message: `${message}未保存的内容将丢失，建议先「保存状态」。`, confirmText: '继续', tone: 'danger' });
  return result === 'confirm';
}

function replaceTileImage(key, entry) {
  releaseImage(state.tileImages[key]);
  state.tileImages[key] = entry;
  // Derived layers no longer match the new overall image.
  const stale = DERIVED_LAYERS.filter(layer => state.layerImages[layer]?.[key]);
  stale.forEach(layer => removeLayerImage(layer, key));
  forgetFeather(key);
  return stale.length;
}

/** Put an uploaded image into a tile's layer. The overall layer of the centre is the source and is replaced by re-importing. */
async function uploadTileImage(key, file, layer = 'overall') {
  const problem = validateImageFile(file);
  if (problem) { toast(problem, 'error'); return; }
  try {
    const entry = await decodeChecked(file, file.name);
    if (layer !== 'overall') {
      setLayerImage(layer, key, entry);
      render();
      markDirty();
      toast(`${LAYER_LABELS[layer]}图片已放入`, 'success');
      return;
    }
    const wipedLayers = replaceTileImage(key, entry);
    render();
    markDirty();
    toast(wipedLayers ? '已替换，该图块的地表/蒙版等分层已失效，需要重新生成' : '图片已放入图块', wipedLayers ? 'info' : 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

function expandFrom(key) {
  const origin = tileOf(key);
  if (!origin || !hasOverall(key)) return 0;
  const split = key === CENTER_KEY ? state.split : 4;
  let added = 0;
  const known = allTiles();
  for (const target of expansionTilesFrom(origin, split, state.hOverlap / 100, state.vOverlap / 100)) {
    if (!isOutwardExpansionTile(origin, target)) continue;
    const id = keyOf(target);
    if (known[id] || hasOverall(id)) continue;
    state.tiles[id] = target;
    added++;
  }
  return added;
}

function removeEmptyTile(key) {
  if (key === CENTER_KEY || hasOverall(key)) return;
  delete state.tiles[key];
  delete state.feathers[key];
  if (state.selectedKey === key) state.selectedKey = CENTER_KEY;
}

// ---------------------------------------------------------------- generation
function currentModel() {
  return runtime.models.find(model => model.id === runtime.modelId) || null;
}

function guardGeneration() {
  if (!currentModel()) { toast('请先选择图片模型（需在 API 设置中启用图片模型）', 'error'); return false; }
  if (memoryMb() > MEMORY_WARN_MB) { toast('已占用较多内存，请先保存项目并清空部分图块', 'error'); return false; }
  return true;
}

function handleGenerationError(error) {
  if (error instanceof GenerationAborted || error?.name === 'AbortError') return;
  if (error?.code === 'storage_quota_exceeded' || error?.status === 413) { toast('存储空间不足，请到空间管理清理后重试', 'error'); return; }
  toast(errorText(error), 'error');
}

let referencedNoticeShown = false;
/**
 * Delete the server copies of finished uploads and results. Runs after every task and on page load;
 * it never throws and never blocks generation. A file that is still referenced elsewhere is kept by
 * the server, so the user is told once instead of being retried forever.
 */
function sweepServerCopies() {
  return flushCleanup({
    onReferenced: ids => {
      if (referencedNoticeShown) return;
      referencedNoticeShown = true;
      toast(`有 ${ids.length} 个文件已被画布或素材库引用，服务端副本未删除。可到空间管理中手动处理。`, 'info');
    },
  }).catch(() => {});
}

function setBusy(id, on, status = '') {
  if (on) runtime.busy.add(id); else runtime.busy.delete(id);
  if (status) runtime.taskStatus.set(id, status); else runtime.taskStatus.delete(id);
  updateTaskInfo();
}

const STATUS_TEXT = { queued: '排队中', running: '生成中' };
function trackedGenerate(id, args) {
  return generateImage({
    ...args,
    model: currentModel(),
    signal: runtime.controller.signal,
    onStatus: status => { runtime.taskStatus.set(id, STATUS_TEXT[status] || status); render(); },
  });
}

/** Neighbour overlap layers of a tile and its pixel size: what the template (and the expansion layout) is drawn on. */
function templateFrame(key, tile) {
  const info = stageInfo();
  const rect = tileRect(tile, info);
  return { layers: templateLayers(tile, key, allTiles(), hasOverall, info), width: rect.width, height: rect.height };
}

/** The template for a tile. A layout from the tile dialog is drawn first, so the neighbours' overlap covers it. */
async function templateBlob(key, tile, layout = null) {
  const { layers, width, height } = templateFrame(key, tile);
  const underlay = layoutSize(layout) ? ctx => drawLayout(ctx, layout, Math.round(width), Math.round(height)) : undefined;
  const blob = await renderTemplate(layers, k => overallFor(k), width, height, underlay);
  return { blob, count: layers.length, width, height };
}

/**
 * Generate the overall-layer image for an empty (or re-rolled) tile from its finished neighbours.
 * `custom` comes from the "本次 API 生成提示词" dialog: { extra, artStyle, layout, styleKeys }.
 * Without it (auto expand) the page-wide prompt is used.
 */
async function generateTile(key, { silent = false, custom = null } = {}) {
  const tile = tileOf(key);
  if (!tile || key === CENTER_KEY || !state.source) return null;
  const id = `overall:${key}`;
  if (runtime.busy.has(id)) return null;
  setBusy(id, true, '准备中');
  render();
  let generated = null;
  const references = [];
  try {
    const layout = custom?.layout || null;
    const { blob, count, width, height } = await templateBlob(key, tile, layout);
    if (!count) throw new Error('周边没有已完成的图片可作参考，请先生成或上传相邻图块');
    references.push(await uploadReference(await shrinkReference(blob), `map_template_${safeName(key)}.png`));
    let prompt;
    if (custom) {
      // Style references: other tiles' overall images, only for art style. A tile unloaded meanwhile is skipped.
      const styles = custom.styleKeys.filter(k => k !== key).slice(0, MAX_STYLE_REFERENCES).map(k => [k, overallFor(k)]).filter(([, entry]) => entry);
      if (styles.length < custom.styleKeys.length) toast('部分风格参考已失效，将忽略失效图片', 'info');
      for (const [k, entry] of styles) references.push(await uploadReference(await styleReferenceBlob(entry), `map_style_${safeName(k)}.jpg`));
      prompt = tilePrompt({
        base: tileBasePrompt(), extra: custom.extra, artStyle: custom.artStyle,
        layoutText: layoutSize(layout) ? layoutPrompt(layout, Math.round(width), Math.round(height), 'expansion') : '', styleCount: styles.length,
      });
    } else {
      prompt = expandPrompt(state.perspective, '', prompts.expand);
    }
    // The tile keeps the aspect of the centre image, whatever frame the first map was generated in.
    generated = await trackedGenerate(id, { prompt, references, ratio: tileRatio(tile) });
    const entry = await fetchResult(generated, blob => decodeChecked(blob, `tile_${safeName(key)}.png`), runtime.controller.signal);
    // The tile may have been deleted or the project replaced while waiting.
    if (!state.tiles[key]) { releaseImage(entry); return null; }
    const wiped = replaceTileImage(key, entry);
    if (wiped && !silent) toast('图块已重新生成，原有分层已失效', 'info');
    markDirty();
    return entry;
  } catch (error) {
    if (!silent) handleGenerationError(error); else throw error;
    return null;
  } finally {
    // Whatever happened, the task is over: free its server copies. A failed download stays queued.
    releaseReferences(references);
    releaseResult(generated);
    setBusy(id, false);
    render();
    sweepServerCopies();
  }
}

const tileRatio = tile => nearestRatio(tile.w * state.source.width, tile.h * state.source.height);
/** Base prompt shown read-only in the tile dialog: the page-wide expansion prompt with the perspective. */
const tileBasePrompt = () => expandPrompt(state.perspective, '', prompts.expand);

/**
 * 分层生成: one request returns every layer of one tile, in plan order — 地表层, 蒙版层, then the
 * 其他层 that have a prompt. The reference is the tile's overall image. Existing layer images are
 * replaced. When the model returns a different number of images nothing is written.
 */
async function generateLayers(key, { silent = false } = {}) {
  const base = overallFor(key);
  if (!base) return;
  const plan = layerGenerationPlan(prompts.layers);
  const id = `layers:${key}`;
  if (runtime.busy.has(id)) return;
  setBusy(id, true, '准备中');
  render();
  let generated = null;
  const references = [];
  const entries = [];
  try {
    references.push(await uploadReference(await shrinkReference(base.blob), `layers_ref_${safeName(key)}.png`));
    generated = await trackedGenerate(id, { prompt: layerGenerationPrompt(plan), references, ratio: nearestRatio(base.width, base.height) });
    const count = generated.images.length;
    if (count !== plan.length) throw new Error(`需要 ${plan.length} 张分层图片，模型返回了 ${count} 张，请重新生成`);
    entries.push(...await fetchResults(generated, (blob, index) => decodeChecked(blob, `${plan[index].layer}_${safeName(key)}.png`), runtime.controller.signal));
    // The overall image may have been replaced or the project reset while waiting.
    if (overallFor(key) !== base) return;
    plan.forEach((item, index) => setLayerImage(item.layer, key, entries[index]));
    entries.length = 0;
    markDirty();
    if (!silent) toast(`分层已生成：${plan.map(item => item.label).join('、')}`, 'success');
  } catch (error) {
    if (!silent) handleGenerationError(error); else throw error;
  } finally {
    entries.forEach(releaseImage);
    releaseReferences(references);
    releaseResult(generated);
    setBusy(id, false);
    render();
    sweepServerCopies();
  }
}

function setLayerImage(layer, key, entry) {
  const items = (state.layerImages[layer] ||= {});
  releaseImage(items[key]);
  items[key] = entry;
}

function removeLayerImage(layer, key) {
  releaseImage(state.layerImages[layer]?.[key]);
  if (state.layerImages[layer]) delete state.layerImages[layer][key];
}

async function runWithLimit(items, limit, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length && !runtime.auto.stop && !runtime.controller.signal.aborted) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

const readCount = (id, fallback, min, max) => clamp(Math.round(Number($(id).value) || fallback), min, max);
const BATCH_OPTIONS = [4, 8];
const concurrencyOf = value => (BATCH_OPTIONS.includes(Number(value)) ? Number(value) : BATCH_OPTIONS[0]);
const concurrency = () => concurrencyOf(state.batch);

/** Right-hand button: open the dialog, or stop a run that is already going. */
function toggleAutoExpand() {
  if (runtime.auto.running) { stopGeneration(); return; }
  if (!state.source) { openGenerate(); return; }
  $('autoDialog').showModal();
}

async function autoExpand() {
  if (!state.source || runtime.auto.running || !guardGeneration()) return;
  const target = readCount('autoCount', 4, 1, 100);
  const limit = concurrency();
  runtime.auto = { running: true, stop: false };
  $('autoProgress').classList.remove('hidden');
  updateTaskInfo();
  let done = 0;
  let failed = 0;
  let skipped = 0;
  try {
    while (done + failed + skipped < target && !runtime.auto.stop) {
      let empties = Object.keys(state.tiles).filter(key => !hasOverall(key) && !runtime.busy.has(`overall:${key}`));
      if (!empties.length) {
        let added = 0;
        for (const key of Object.keys(state.tileImages)) added += expandFrom(key);
        if (!added) break;
        render();
        empties = Object.keys(state.tiles).filter(key => !hasOverall(key));
      }
      const batch = empties.slice(0, Math.min(limit, target - done - failed - skipped));
      if (!batch.length) break;
      await runWithLimit(batch, limit, async key => {
        try {
          const entry = await generateTile(key, { silent: true });
          // null without an error means the tile was removed or the project replaced meanwhile.
          if (entry) done++;
        } catch (error) {
          // Giving up on a task the user stopped waiting for is not a generation failure.
          if (error instanceof GenerationAborted || error?.name === 'AbortError') { skipped++; return; }
          failed++;
          handleGenerationError(error);
          // A quota or permission failure will repeat for every remaining tile.
          if (error?.code === 'storage_quota_exceeded' || error?.status === 403 || error?.status === 413) runtime.auto.stop = true;
        }
        $('autoProgressBar').style.width = `${Math.round(((done + failed + skipped) / target) * 100)}%`;
      });
      if (failed && !done) break;
    }
    const stoppedNote = skipped ? `，${skipped} 张已停止等待（服务端仍会完成并计费）` : '';
    toast(runtime.auto.stop ? `已停止：完成 ${done} 张，失败 ${failed} 张${stoppedNote}` : `自动扩图结束：完成 ${done} 张，失败 ${failed} 张`, failed ? 'error' : 'success');
  } finally {
    runtime.auto = { running: false, stop: false };
    $('autoProgress').classList.add('hidden');
    $('autoProgressBar').style.width = '0%';
    updateTaskInfo();
    render();
  }
}

function stopGeneration() {
  runtime.auto.stop = true;
  const pending = runtime.busy.size;
  runtime.controller.abort();
  runtime.controller = new AbortController();
  if (pending) toast(`已停止等待 ${pending} 个任务。它们已提交到服务端，仍会完成并计费；这些任务的结果图不会被自动清理，服务端会在保留期（默认 7 天）后自动删除。`, 'info');
  updateTaskInfo();
}

// ---------------------------------------------------------------- export
function exportBounds(layer) {
  const tiles = Object.entries(allTiles()).filter(([key]) => imageFor(key, layer)).map(([, tile]) => tile);
  return boundsOf(tiles, state.source.width, state.source.height);
}

async function stitchedCanvas(layer) {
  const bounds = exportBounds(layer);
  if (!bounds) return null;
  if (bounds.width * bounds.height > MAX_EXPORT_PIXELS) throw new Error('导出范围超过 1.28 亿像素，请减少地图范围');
  const canvas = createCanvas(bounds.width, bounds.height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  for (const [key, tile] of Object.entries(allTiles())) {
    const entry = imageFor(key, layer);
    if (!entry) continue;
    const left = Math.round((tile.x - bounds.minX) * bounds.unitW);
    const top = Math.round((tile.y - bounds.minY) * bounds.unitH);
    const w = Math.max(1, Math.round(tile.w * bounds.unitW));
    const h = Math.max(1, Math.round(tile.h * bounds.unitH));
    const feather = key === CENTER_KEY ? normalizeFeather() : featherFor(key);
    ctx.drawImage(hasFeather(feather) ? featheredCanvas(entry.image, w, h, feather) : entry.image, left, top, w, h);
  }
  return canvas;
}

const projectName = () => baseName(state.source?.name);

async function exportPng() {
  try {
    const canvas = await stitchedCanvas(state.activeLayer);
    if (!canvas) { toast(`${LAYER_LABELS[state.activeLayer]}还没有可导出的图片`, 'error'); return; }
    downloadBlob(await canvasToBlob(canvas), `${projectName()}_${state.activeLayer}.png`);
    toast('PNG 已导出', 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

async function exportLayersZip() {
  try {
    // Every layer uses the same canvas extent so the files stack exactly.
    const everyTile = Object.entries(allTiles()).filter(([key]) => LAYERS.some(layer => imageFor(key, layer))).map(([, tile]) => tile);
    const common = boundsOf(everyTile, state.source.width, state.source.height);
    if (common.width * common.height > MAX_EXPORT_PIXELS) throw new Error('导出范围超过 1.28 亿像素，请减少地图范围');
    const entries = [];
    for (const layer of LAYERS) {
      if (!Object.keys(allTiles()).some(key => imageFor(key, layer))) continue;
      const canvas = createCanvas(common.width, common.height);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      for (const [key, tile] of Object.entries(allTiles())) {
        const entry = imageFor(key, layer);
        if (!entry) continue;
        const w = Math.max(1, Math.round(tile.w * common.unitW));
        const h = Math.max(1, Math.round(tile.h * common.unitH));
        const feather = key === CENTER_KEY ? normalizeFeather() : featherFor(key);
        ctx.drawImage(hasFeather(feather) ? featheredCanvas(entry.image, w, h, feather) : entry.image,
          Math.round((tile.x - common.minX) * common.unitW), Math.round((tile.y - common.minY) * common.unitH), w, h);
      }
      entries.push({ name: `${projectName()}_${layer}.png`, data: await canvasToBlob(canvas) });
    }
    if (!entries.length) { toast('没有可导出的图层', 'error'); return; }
    downloadBlob(await createZip(entries), `${projectName()}_layers.zip`);
    toast(`已导出 ${entries.length} 个图层`, 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

async function exportPsd() {
  try {
    const everyTile = Object.entries(allTiles()).filter(([key]) => LAYERS.some(layer => imageFor(key, layer))).map(([, tile]) => tile);
    const bounds = boundsOf(everyTile, state.source.width, state.source.height);
    if (!bounds) { toast('没有可导出的图片', 'error'); return; }
    if (bounds.width * bounds.height > MAX_EXPORT_PIXELS) throw new Error('导出范围超过 1.28 亿像素，请减少地图范围');
    const layers = [];
    // PSD lists the bottom layer first: 整体 → 地表 → 蒙版 → 其他层1 → 其他层2.
    for (const layer of LAYERS) {
      for (const [key, tile] of Object.entries(allTiles())) {
        const entry = imageFor(key, layer);
        if (!entry) continue;
        const w = Math.max(1, Math.round(tile.w * bounds.unitW));
        const h = Math.max(1, Math.round(tile.h * bounds.unitH));
        const feather = key === CENTER_KEY || layer !== 'overall' ? normalizeFeather() : featherFor(key);
        const canvas = featheredCanvas(entry.image, w, h, feather);
        layers.push({
          name: `${layer}_${key === CENTER_KEY ? 'source' : key}`,
          hidden: layer !== state.activeLayer,
          left: Math.round((tile.x - bounds.minX) * bounds.unitW),
          top: Math.round((tile.y - bounds.minY) * bounds.unitH),
          imageData: canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height),
        });
      }
    }
    const composite = await stitchedCanvas(state.activeLayer === 'overall' || exportBounds(state.activeLayer) ? state.activeLayer : 'overall');
    const merged = createCanvas(bounds.width, bounds.height);
    if (composite) merged.getContext('2d').drawImage(composite, 0, 0);
    downloadBlob(layeredPsdBlob(bounds.width, bounds.height, merged.getContext('2d').getImageData(0, 0, bounds.width, bounds.height), layers), `${projectName()}.psd`);
    toast('PSD 已导出', 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

// ---------------------------------------------------------------- project persistence
function snapshot() {
  const wrap = image => (image ? { blob: image.blob, name: image.name, width: image.width, height: image.height } : null);
  return {
    source: wrap(state.source),
    tiles: state.tiles,
    tileImages: Object.fromEntries(Object.entries(state.tileImages).map(([key, image]) => [key, wrap(image)])),
    layerImages: Object.fromEntries(Object.entries(state.layerImages).map(([layer, items]) => [
      layer, Object.fromEntries(Object.entries(items).map(([key, image]) => [key, wrap(image)])),
    ])),
    feathers: state.feathers,
    activeLayer: state.activeLayer,
    selectedKey: state.selectedKey,
    horizontalOverlapPercent: state.hOverlap,
    verticalOverlapPercent: state.vOverlap,
    expandSplit: state.split,
    pan: state.pan,
    zoom: state.zoom,
    hidePreviewBorders: state.hideBorders,
    hiddenPreviewTiles: state.hiddenTiles,
    perspective: state.perspective,
  };
}

async function applyProject(data) {
  runtime.restoring = true;
  try {
    const decode = async image => (image ? decodeChecked(image.blob, image.name) : null);
    const source = await decode(data.source);
    const tileImages = {};
    for (const [key, image] of Object.entries(data.tileImages)) tileImages[key] = await decode(image);
    const layerImages = {};
    for (const [layer, items] of Object.entries(data.layerImages)) {
      layerImages[layer] = {};
      for (const [key, image] of Object.entries(items)) layerImages[layer][key] = await decode(image);
    }
    resetState();
    Object.assign(state, {
      source, tiles: data.tiles, tileImages, layerImages, feathers: data.feathers,
      activeLayer: data.activeLayer, selectedKey: data.selectedKey, hOverlap: data.horizontalOverlapPercent, vOverlap: data.verticalOverlapPercent,
      split: data.expandSplit, pan: data.pan, zoom: data.zoom, hideBorders: data.hidePreviewBorders, hiddenTiles: data.hiddenPreviewTiles,
      perspective: data.perspective,
    });
    if (!tileOf(state.selectedKey)) state.selectedKey = CENTER_KEY;
    syncControls();
    render();
    if (!source) { state.pan = { x: 0, y: 0 }; }
  } finally {
    runtime.restoring = false;
  }
}

async function autosave() {
  if (!state.source || runtime.restoring) return;
  try {
    if (runtime.imagesDirty) {
      runtime.imagesDirty = false;
      try {
        const project = await packProject(snapshot());
        if (session !== runtime.session) return;
        await cache.write(project);
      } catch (error) {
        runtime.imagesDirty = true;
        throw error;
      }
    } else {
      // Only light settings changed: the image archive in the cache is still current.
      await cache.writeSettings(lightSettings(cacheSettingsSource()));
    }
    if (session !== runtime.session) return;
    if (!runtime.imagesDirty) runtime.dirty = false;
    refreshCacheInfo();
  } catch (error) {
    $('cacheInfo').textContent = `本地缓存失败：${errorText(error)}。请手动保存项目。`;
  }
}

async function refreshCacheInfo() {
  try {
/** The view/settings fields in the shape project.js stores them. */
function cacheSettingsSource() {
  return {
    feathers: state.feathers,
    activeLayer: state.activeLayer,
    selectedKey: state.selectedKey,
    horizontalOverlapPercent: state.hOverlap,
    verticalOverlapPercent: state.vOverlap,
    expandSplit: state.split,
    pan: state.pan,
    zoom: state.zoom,
    hidePreviewBorders: state.hideBorders,
    hiddenPreviewTiles: state.hiddenTiles,
    perspective: state.perspective,
  };
}

    const size = await cache.size();
    $('cacheInfo').textContent = size ? `本地缓存 ${(size / 1024 / 1024).toFixed(1)} MB，刷新后自动恢复。缓存不能替代「保存状态」。` : '尚无本地缓存。缓存不能替代「保存状态」。';
  } catch (error) {
    $('cacheInfo').textContent = `本地缓存不可用：${errorText(error)}`;
  }
}

async function saveProject() {
  try {
    downloadBlob(await packProject(snapshot()), `${projectName()}_map_stitch_state.zip`);
    runtime.dirty = false;
    toast('项目已保存', 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

async function loadProject(file) {
  if (!file) return;
  if (state.source && !(await confirmReplace('加载项目会替换当前项目。'))) return;
  try {
    await applyProject(await unpackProject(file));
    fitView();
    markDirty();
    toast('项目已加载', 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

/**
 * Append another project: its centre image is aligned to the selected empty tile and everything
 * else keeps its relative offset. Anything that would overwrite a finished tile aborts the merge.
 */
async function appendProject(file) {
  if (!file || !state.source) return;
  const anchorKey = state.selectedKey;
  if (anchorKey === CENTER_KEY || hasOverall(anchorKey) || !state.tiles[anchorKey]) {
    toast('请先在画布上选中一个空图块作为附加位置', 'error');
    return;
  }
  try {
    const data = await unpackProject(file);
    if (!data.source) throw new Error('该项目没有中心图，无法附加');
    const anchor = state.tiles[anchorKey];
    const placed = { [CENTER_KEY]: { tile: { ...CENTER_TILE }, image: data.source } };
    for (const [key, image] of Object.entries(data.tileImages)) if (data.tiles[key]) placed[key] = { tile: data.tiles[key], image };
    // Shift so the incoming top-left-most image lands on the chosen tile.
    const frames = Object.values(placed).map(item => item.tile);
    const minY = Math.min(...frames.map(t => t.y));
    const topRow = Object.values(placed).filter(item => Math.abs(item.tile.y - minY) < 1e-4);
    const left = topRow.reduce((a, b) => (a.tile.x <= b.tile.x ? a : b));
    const dx = anchor.x - left.tile.x;
    const dy = anchor.y - left.tile.y;
    const additions = [];
    for (const item of Object.values(placed)) {
      const tile = { ...item.tile, x: item.tile.x + dx, y: item.tile.y + dy };
      const key = keyOf(tile);
      if (hasOverall(key)) throw new Error(`附加位置与现有图片重叠（${key}），已取消，当前项目未改动`);
      additions.push({ key, tile, image: item.image });
    }
    const decoded = [];
    for (const item of additions) decoded.push({ ...item, entry: await decodeChecked(item.image.blob, item.image.name) });
    for (const item of decoded) {
      state.tiles[item.key] = item.tile;
      state.tileImages[item.key] = item.entry;
    }
    render();
    markDirty();
    toast(`已附加 ${decoded.length} 张图片`, 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

// ---------------------------------------------------------------- controls
function syncControls() {
  $('hOverlap').value = state.hOverlap;
  $('vOverlap').value = state.vOverlap;
  $('hOverlapValue').textContent = `${state.hOverlap}%`;
  $('vOverlapValue').textContent = `${state.vOverlap}%`;
  paintRange($('hOverlap'));
  paintRange($('vOverlap'));
  $('perspectiveSelect').value = state.perspective;
  $('batchSelect').value = String(state.batch);
}

function renderModelControls() {
  const select = $('modelSelect');
  const models = runtime.models;
  if (!models.some(m => m.id === runtime.modelId)) runtime.modelId = models[0]?.id || '';
  // One list for all providers; the provider name is part of the label so equal model names stay apart.
  select.innerHTML = models.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === runtime.modelId ? 'selected' : ''}>${escapeHtml(`${m.label} · ${m.connectionName}`)}</option>`).join('')
    || '<option value="">无可用图片模型</option>';
  select.disabled = !models.length;
  select.title = models.length ? '' : '没有可用的图片模型。请管理员在 API 设置中启用图片模型并授权。';
}

async function initModels() {
  try { runtime.models = await loadImageModels(); } catch (error) { runtime.models = []; toast(`加载模型失败：${errorText(error)}`, 'error'); }
  renderModelControls();
}

// ---------------------------------------------------------------- custom generate dialog
const generateState = {
  ratio: DEFAULT_RATIO,
  layout: null,          // structured layout { strokes, labels, elements }; stays editable
  result: null,          // { blob, url } once a map has been generated
  controller: null,
  busy: false,
};

function renderSegments() {
  $('perspectiveSeg').innerHTML = PERSPECTIVES.map(item =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-perspective" data-ms-value="${item.value}" aria-pressed="${state.perspective === item.value}" aria-checked="${state.perspective === item.value}">${item.label}</button>`).join('');
  $('ratioSeg').innerHTML = ASPECT_RATIOS.map(item =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-ratio" data-ms-value="${item.value}" aria-pressed="${generateState.ratio === item.value}" aria-checked="${generateState.ratio === item.value}">${item.label}</button>`).join('');
}

/** Everything in the dialog that depends on the form: the run button, the layout summary and the character count. */
function syncGenerateForm() {
  const details = $('detailsInput').value;
  $('detailsCount').textContent = `${details.length} / 6000`;
  const hasResult = Boolean(generateState.result);
  $('generateFields').classList.toggle('hidden', hasResult);
  $('generateResult').classList.toggle('hidden', !hasResult);
  $('generateFields').disabled = generateState.busy;
  $('generateRunBtn').classList.toggle('hidden', hasResult);
  $('generateUseBtn').classList.toggle('hidden', !hasResult);
  $('generateRedoBtn').classList.toggle('hidden', !hasResult);
  $('generateRunBtn').disabled = generateState.busy || !details.trim();
  const size = layoutSize(generateState.layout);
  $('layoutOpenBtn').textContent = size ? '编辑地图布局' : '规划地图布局';
  $('layoutSummary').classList.toggle('hidden', !size);
  $('layoutClearBtn').classList.toggle('hidden', !size);
  $('layoutSummary').textContent = `已设置 ${generateState.layout?.strokes.length ?? 0} 处绘制、${generateState.layout?.elements?.length ?? 0} 个图片元素`;
  renderLayoutThumb();
  renderSegments();
}

// The thumbnail fits in this box, keeping the frame's aspect ratio (wide frames are width-bound,
// tall ones height-bound), so a 9:16 layout stays tall instead of being squashed.
const THUMB_MAX_WIDTH = 320;
const THUMB_MAX_HEIGHT = 180;
/**
 * Thumbnail of the planned layout in the custom generate dialog. It is drawn by the same function as
 * the reference image sent to the model, on the background the editor shows, so it matches both.
 * It follows the chosen frame and disappears when the layout is cleared.
 */
function renderLayoutThumb() {
  const wrap = $('layoutThumbBtn');
  const layout = generateState.layout;
  wrap.classList.toggle('hidden', !layoutSize(layout));
  if (!layoutSize(layout)) return;
  const { width, height } = aspectOf(generateState.ratio);
  const scale = Math.min(THUMB_MAX_WIDTH / width, THUMB_MAX_HEIGHT / height);
  const canvas = $('layoutThumb');
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale * ratio);
  canvas.height = Math.round(height * scale * ratio);
  canvas.style.width = `${Math.round(width * scale)}px`;
  canvas.style.height = `${Math.round(height * scale)}px`;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#faf7f0';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawLayout(ctx, layout, canvas.width, canvas.height);
}

function openGenerate() {
  generateState.result = null;
  generateState.busy = false;
  generateState.ratio = generateState.ratio || DEFAULT_RATIO;
  $('generateStatus').textContent = '';
  syncGenerateForm();
  $('generateDialog').showModal();
  $('detailsInput').focus();
}

/** The layout drawn on a canvas of the chosen map size: the first reference image sent to the model. */
function layoutReference() {
  const { width, height } = aspectOf(generateState.ratio);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  drawLayout(ctx, generateState.layout, width, height);
  return canvasToBlob(canvas);
}

async function runBaseGenerate() {
  const details = $('detailsInput').value.trim();
  if (!details) { toast('请填写地图描述', 'error'); return; }
  if (!guardGeneration()) return;
  const { width, height } = aspectOf(generateState.ratio);
  const controller = new AbortController();
  generateState.controller = controller;
  generateState.busy = true;
  syncGenerateForm();
  $('generateStatus').textContent = '正在提交…';
  let generated = null;
  const references = [];
  try {
    const hasLayout = layoutSize(generateState.layout) > 0;
    if (hasLayout) references.push(await uploadReference(await layoutReference(), 'layout.png'));
    const prompt = basePrompt({ perspective: state.perspective, details, layoutText: hasLayout ? layoutPrompt(generateState.layout, width, height) : '' });
    generated = await generateImage({
      model: currentModel(), prompt, references, ratio: generateState.ratio, signal: controller.signal,
      onStatus: status => { $('generateStatus').textContent = `${STATUS_TEXT[status] || status}…`; },
    });
    // The preview needs the bytes in the browser; the server copy is released once they are decoded.
    const blob = await fetchResult(generated, async downloaded => { await loadImage(downloaded).then(releaseImage); return downloaded; }, controller.signal);
    generateState.result = { blob, url: URL.createObjectURL(blob) };
    $('generatePreview').src = generateState.result.url;
    $('generateStatus').textContent = '';
  } catch (error) {
    $('generateStatus').textContent = '';
    handleGenerationError(error);
  } finally {
    releaseReferences(references);
    releaseResult(generated);
    generateState.busy = false;
    generateState.controller = null;
    syncGenerateForm();
    sweepServerCopies();
  }
}

function discardGenerated() {
  if (generateState.result) URL.revokeObjectURL(generateState.result.url);
  generateState.result = null;
}

async function useBaseGenerate() {
  if (!generateState.result) return;
  if (state.source && !(await confirmReplace('使用这张地图会替换当前项目。'))) return;
  try {
    await setSource(generateState.result.blob, `generated_${Date.now()}.png`);
    // The frame chosen for the base map also becomes the page's perspective, as in the original page.
    $('perspectiveSelect').value = state.perspective;
    closeGenerate();
  } catch (error) { toast(errorText(error), 'error'); }
}

function closeGenerate() {
  generateState.controller?.abort();
  discardGenerated();
  $('generateDialog').close();
}

// ---------------------------------------------------------------- layout planner
const layoutEditor = createLayoutEditor({
  modeSelect: $('layoutModes'), hint: $('layoutHint'), uploadBtn: $('layoutUploadBtn'), uploadInput: $('layoutUploadInput'),
  error: $('layoutError'), colorsWrap: $('layoutColorsWrap'), colors: $('layoutColors'), meaning: $('layoutMeaning'), meaningLabel: $('layoutMeaningLabel'),
  widthWrap: $('layoutWidthWrap'), widthInput: $('layoutWidth'), widthValue: $('layoutWidthValue'), sizeWrap: $('layoutSizeWrap'), sizeInput: $('layoutSize'),
  sizeValue: $('layoutSizeValue'), elementSelect: $('layoutElementSelect'), removeBtn: $('layoutRemoveBtn'), undoBtn: $('layoutUndo'), clearBtn: $('layoutClear'),
  drawTools: $('layoutDrawTools'), polygonTools: $('layoutPolygonTools'), polygonDone: $('layoutPolygonDone'), polygonCancel: $('layoutPolygonCancel'),
  applyBtn: $('layoutApplyBtn'), cancelBtn: $('layoutCancelBtn'), svg: $('layoutSvg'), title: $('layoutTitle'), note: $('layoutNote'),
});

function openLayoutEditor() {
  layoutEditor.open(generateState.layout, aspectOf(generateState.ratio), {
    onApply: layout => {
      generateState.layout = layoutSize(layout) ? layout : null;
      $('layoutDialog').close();
      syncGenerateForm();
    },
    onCancel: () => $('layoutDialog').close(),
  });
  $('layoutDialog').showModal();
}
// Escape closes a <dialog> without going through the buttons; drop any half-drawn shape then.
$('layoutDialog').addEventListener('close', () => layoutEditor.reset());
$('generateDialog').addEventListener('close', () => { generateState.controller?.abort(); discardGenerated(); });
// The layout is the only thing the original page protects from a stray click on the backdrop.
$('layoutDialog').addEventListener('cancel', () => {});
$('detailsInput').addEventListener('input', syncGenerateForm);

// ---------------------------------------------------------------- tile API generate dialog
// The original page's "本次 API 生成提示词": the tile's own request, layout, art style and style
// references, then the task is submitted. Ratio and resolution follow the tile and cannot change.
const LAST_EXTRA_KEY = 'mediaforge.mapStitch.lastExtraPrompt';
const tileDialog = { key: '', session: -1, layout: null, styleOpen: false, styleKeys: [] };

function readLastExtra() {
  try { return localStorage.getItem(LAST_EXTRA_KEY) || ''; } catch { return ''; }
}
function saveLastExtra(text) {
  try { localStorage.setItem(LAST_EXTRA_KEY, text); } catch { /* private mode: not remembered */ }
}

/** Other tiles with a finished overall image (the centre included): the style reference choices. */
function styleCandidates(key) {
  return Object.entries(allTiles())
    .filter(([k]) => k !== key && hasOverall(k))
    .map(([k, tile]) => ({ key: k, label: k === CENTER_KEY ? '主图' : labelForTile(tile) || k, url: overallFor(k).url }));
}

function openTileDialog(key) {
  const tile = tileOf(key);
  if (!tile || key === CENTER_KEY || !state.source) return;
  if (isBusy(key)) { toast('该块正在 API 生成中', 'info'); return; }
  Object.assign(tileDialog, { key, session: runtime.session, layout: null, styleOpen: false, styleKeys: [] });
  $('tileExtraPrompt').value = readLastExtra();
  $('tileArtToggle').checked = false;
  $('tileArtInput').value = '';
  syncTileDialog();
  $('tileDialog').showModal();
  $('tileExtraPrompt').focus();
}

/** False (and the dialog closes) when the project was replaced or the tile removed since the dialog opened. */
function tileDialogFresh() {
  if (tileDialog.session === runtime.session && state.tiles[tileDialog.key]) return true;
  $('tileDialog').close();
  toast('地图已更新，请重新打开扩图设置', 'info');
  return false;
}

function syncTileDialog() {
  const { key } = tileDialog;
  const tile = tileOf(key);
  if (!tile) return;
  $('tileDialogLabel').textContent = labelForTile(tile) || key;
  $('tileBasePrompt').value = tileBasePrompt();
  $('tileRatio').textContent = tileRatio(tile);
  $('tilePerspectiveSeg').innerHTML = PERSPECTIVES.map(item =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-tile-perspective" data-ms-value="${item.value}" aria-pressed="${state.perspective === item.value}" aria-checked="${state.perspective === item.value}">${item.label}</button>`).join('');
  const strokes = tileDialog.layout?.strokes.length ?? 0;
  const elements = tileDialog.layout?.elements?.length ?? 0;
  const summary = [strokes ? `${strokes} 笔布局引导` : '', elements ? `${elements} 个图片元素` : ''].filter(Boolean).join('、');
  $('tileLayoutBtn').textContent = summary ? '编辑布局' : '绘制布局';
  $('tileLayoutSummary').textContent = summary ? `已应用 ${summary}` : '';
  $('tileLayoutSummary').classList.toggle('hidden', !summary);
  const art = $('tileArtToggle').checked;
  $('tileArtPanel').classList.toggle('hidden', !art);
  $('tileDialog').classList.toggle('is-art', art);
  $('tileArtCount').textContent = `${$('tileArtInput').value.length} / ${MAX_ART_STYLE_LENGTH}`;
  const styling = tileDialog.styleOpen || tileDialog.styleKeys.length > 0;
  $('tileStyleBtn').textContent = styling ? '取消参考' : '风格参考';
  $('tileStyleBtn').classList.toggle('is-active', styling);
  $('tileStylePanel').classList.toggle('hidden', !tileDialog.styleOpen);
  if (tileDialog.styleOpen) {
    $('tileStyleCount').textContent = `风格参考（已选 ${tileDialog.styleKeys.length}/${MAX_STYLE_REFERENCES}）`;
    $('tileStyleGrid').innerHTML = styleCandidates(key).map(item => {
      const picked = tileDialog.styleKeys.includes(item.key);
      return `<button type="button" class="ms-style-item" data-ms-action="pick-tile-style" data-ms-value="${escapeHtml(item.key)}" aria-pressed="${picked}"><img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.label)}风格参考"><span>${escapeHtml(item.label)}</span></button>`;
    }).join('');
  }
}

function toggleTileStyle() {
  if (tileDialog.styleOpen || tileDialog.styleKeys.length) {
    tileDialog.styleOpen = false;
    tileDialog.styleKeys = [];
  } else if (!styleCandidates(tileDialog.key).length) {
    toast('暂无其他已生成的整体层可作为风格参考', 'info');
    return;
  } else {
    tileDialog.styleOpen = true;
  }
  syncTileDialog();
}

function pickTileStyle(styleKey) {
  const keys = tileDialog.styleKeys;
  if (keys.includes(styleKey)) tileDialog.styleKeys = keys.filter(k => k !== styleKey);
  else if (keys.length >= MAX_STYLE_REFERENCES) { toast(`最多选择 ${MAX_STYLE_REFERENCES} 张风格参考图`, 'info'); return; }
  else tileDialog.styleKeys = [...keys, styleKey];
  syncTileDialog();
}

/** Layout for this tile, drawn on the tile's own canvas with the neighbours' overlap on top. */
function openTileLayout() {
  if (!tileDialogFresh()) return;
  const { key } = tileDialog;
  const frame = templateFrame(key, tileOf(key));
  if (!frame.layers.length) { toast('周边没有可用于生成重叠像素的已完成图片', 'error'); return; }
  const layers = frame.layers.map(layer => ({ ...layer, url: overallFor(layer.key).url }));
  layoutEditor.open(tileDialog.layout, { width: Math.round(frame.width), height: Math.round(frame.height) }, {
    onApply: layout => {
      $('layoutDialog').close();
      if (!tileDialogFresh()) return;
      tileDialog.layout = layoutSize(layout) ? layout : null;
      syncTileDialog();
    },
    onCancel: () => $('layoutDialog').close(),
  }, { purpose: 'expansion', layers });
  $('layoutDialog').showModal();
}

async function runTileDialog() {
  if (!tileDialogFresh()) return;
  if (!guardGeneration()) return;
  const extra = $('tileExtraPrompt').value;
  const custom = {
    extra,
    artStyle: $('tileArtToggle').checked ? $('tileArtInput').value.slice(0, MAX_ART_STYLE_LENGTH) : '',
    layout: tileDialog.layout,
    styleKeys: tileDialog.styleKeys.slice(0, MAX_STYLE_REFERENCES),
  };
  const { key } = tileDialog;
  saveLastExtra(extra);
  $('tileDialog').close();
  await generateTile(key, { custom });
}

$('tileDialog').addEventListener('close', () => Object.assign(tileDialog, { layout: null, styleOpen: false, styleKeys: [] }));
$('tileArtToggle').addEventListener('change', () => { if (!$('tileArtToggle').checked) $('tileArtInput').value = ''; syncTileDialog(); });
$('tileArtInput').addEventListener('input', () => { $('tileArtCount').textContent = `${$('tileArtInput').value.length} / ${MAX_ART_STYLE_LENGTH}`; });

// ---------------------------------------------------------------- settings
function openSettings() {
  $('settingsExpand').value = prompts.expand;
  $('settingsLayers').innerHTML = DERIVED_LAYERS.map(layer => {
    const placeholder = DEFAULT_LAYER_PROMPTS[layer] ? '留空则使用默认提示词' : '留空则不生成';
    // 其他层的默认值是空，恢复默认即清空（不生成该层）。
    return `<div class="ms-field"><div class="ms-field-head"><label class="ms-label" for="settingsLayer-${layer}">${LAYER_LABELS[layer]}提示词</label>`
      + `<button type="button" class="ms-link-btn" data-ms-action="reset-layer-prompt" data-ms-value="${layer}">恢复默认</button></div>`
      + `<textarea id="settingsLayer-${layer}" class="transfer-prompt" data-ms-layer-prompt="${layer}" rows="3" placeholder="${placeholder}">${escapeHtml(prompts.layers[layer])}</textarea></div>`;
  }).join('');
  $('settingsDialog').showModal();
}

function saveSettings() {
  prompts.expand = $('settingsExpand').value.trim() || EXPAND_PROMPT;
  for (const field of document.querySelectorAll('[data-ms-layer-prompt]')) {
    const layer = field.dataset.msLayerPrompt;
    // An empty 地表 / 蒙版 prompt falls back to the default; an empty 其他层 means "do not generate".
    prompts.layers[layer] = field.value.trim() || DEFAULT_LAYER_PROMPTS[layer];
  }
  savePromptSettings(prompts);
  $('settingsDialog').close();
  render();
  toast('设置已保存', 'success');
}

// ---------------------------------------------------------------- custom layering
// The original page's 自定义分层: pick a layering method, run one request per layer, then choose for
// every result which layer it goes to (or skip it) and apply them together.
const layering = { key: '', session: -1, preset: 'default', rows: Array(CUSTOM_LAYER_COUNT).fill(''), plan: [], results: [], running: false, controller: null };

function openLayering(key) {
  if (!overallFor(key)) return;
  if (layersBusy(key)) { toast('该图块正在处理，请稍后重试', 'info'); return; }
  discardLayeringResults();
  Object.assign(layering, { key, session: runtime.session, results: [], plan: [], running: false });
  $('layeringStatus').textContent = '';
  syncLayering();
  $('layeringDialog').showModal();
}

const layeringLabel = key => (key === CENTER_KEY ? '主图' : labelForTile(tileOf(key)) || key);

function syncLayering() {
  const picking = !layering.results.length;
  $('layeringTitle').textContent = picking ? '选择分层方式' : `自定义分层 · ${layeringLabel(layering.key)}`;
  $('layeringPick').classList.toggle('hidden', !picking);
  $('layeringResults').classList.toggle('hidden', picking);
  $('layeringStartBtn').classList.toggle('hidden', !picking);
  $('layeringApplyBtn').classList.toggle('hidden', picking);
  $('layeringRetryBtn').classList.toggle('hidden', !(picking && layering.plan.length && $('layeringStatus').dataset.failed === '1'));
  if (picking) {
    $('layeringPresets').innerHTML = LAYERING_PRESETS.map(item =>
      `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-layering-preset" data-ms-value="${item.value}" aria-pressed="${layering.preset === item.value}" aria-checked="${layering.preset === item.value}" ${layering.running ? 'disabled' : ''}>${item.label}</button>`).join('');
    $('layeringHint').textContent = PRESET_HINTS[layering.preset];
    const list = $('layeringLayers');
    if (layering.preset === 'custom') {
      list.innerHTML = layering.rows.map((row, index) => `<li><input class="size-select" data-ms-layering-row="${index}" aria-label="第 ${index + 1} 层" placeholder="第 ${index + 1} 层" value="${escapeHtml(row)}" ${layering.running ? 'disabled' : ''}></li>`).join('');
    } else if (layering.preset === 'default') {
      list.innerHTML = layeringPlan('default', prompts.layers).map(item => `<li>${escapeHtml(item.label)}</li>`).join('');
    } else {
      list.innerHTML = PRESET_LAYERS[layering.preset].map(text => `<li>${escapeHtml(text)}</li>`).join('');
    }
    const plan = currentLayeringPlan();
    $('layeringStartBtn').disabled = layering.running || !plan.length;
    $('layeringStartBtn').querySelector('span').textContent = layering.running ? '正在分层…' : plan.length ? `开始分层（${plan.length} 次生成）` : '开始分层';
  } else {
    renderLayeringResults();
  }
}

const currentLayeringPlan = () => layeringPlan(layering.preset, prompts.layers, layering.rows);

function renderLayeringResults() {
  const taken = new Set(layering.results.map(item => item.destination).filter(value => value !== 'skip'));
  $('layeringResults').innerHTML = layering.results.map((item, index) => {
    const options = DERIVED_LAYERS.map(layer => {
      const replace = imageFor(layering.key, layer) ? '（替换已有图片）' : '';
      const disabled = layer !== item.destination && taken.has(layer) ? 'disabled' : '';
      return `<option value="${layer}" ${layer === item.destination ? 'selected' : ''} ${disabled}>${LAYER_LABELS[layer]}${replace}</option>`;
    }).join('');
    return `<label class="ms-layering-result"><img src="${item.entry.url}" alt="分层结果 ${index + 1}"><span title="${escapeHtml(item.label)}">${index + 1}. ${escapeHtml(item.label)}</span>
      <select class="size-select" data-ms-layering-dest="${index}" aria-label="分层结果 ${index + 1} 写入图层"><option value="skip" ${item.destination === 'skip' ? 'selected' : ''}>跳过此图</option>${options}</select></label>`;
  }).join('');
  $('layeringApplyBtn').disabled = !layering.results.some(item => item.destination !== 'skip');
}

/** One request per layer of the plan, run with the page's 同时生成 limit. All results are kept in the dialog until applied. */
async function runLayering() {
  const plan = currentLayeringPlan();
  if (!plan.length || layering.running || !guardGeneration()) return;
  if (layering.session !== runtime.session || !overallFor(layering.key)) { $('layeringDialog').close(); toast('地图已更新，请重新打开自定义分层', 'info'); return; }
  const { key } = layering;
  const base = overallFor(key);
  const controller = new AbortController();
  Object.assign(layering, { running: true, controller, plan });
  runtime.layering.add(key);
  $('layeringStatus').dataset.failed = '';
  render();
  syncLayering();
  const results = Array(plan.length).fill(null);
  let finished = 0;
  let failure = null;
  const status = () => { $('layeringStatus').textContent = `正在分层… 已完成 ${finished} / ${plan.length}`; };
  status();
  try {
    await runWithLimit(plan.map((_, index) => index), concurrency(), async index => {
      if (failure || controller.signal.aborted) return;
      let generated = null;
      const references = [];
      try {
        references.push(await uploadReference(await shrinkReference(base.blob), `layering_ref_${safeName(key)}_${index + 1}.png`));
        generated = await generateImage({ model: currentModel(), prompt: plan[index].prompt, references, ratio: nearestRatio(base.width, base.height), signal: controller.signal });
        results[index] = await fetchResult(generated, blob => decodeChecked(blob, `layering_${safeName(key)}_${index + 1}.png`), controller.signal);
        finished++;
        status();
      } catch (error) {
        failure ||= error;
      } finally {
        releaseReferences(references);
        releaseResult(generated);
      }
    });
    if (controller.signal.aborted) throw new GenerationAborted();
    if (failure) throw failure;
    layering.results = plan.map((item, index) => ({ label: item.label, entry: results[index], destination: item.suggested }));
    $('layeringStatus').textContent = '为每张结果选择写入的图层，或跳过。';
  } catch (error) {
    results.forEach(entry => entry && releaseImage(entry));
    if (!(error instanceof GenerationAborted || error?.name === 'AbortError')) {
      $('layeringStatus').textContent = `分层失败：${errorText(error)}`;
      $('layeringStatus').dataset.failed = '1';
      handleGenerationError(error);
    }
  } finally {
    layering.running = false;
    layering.controller = null;
    runtime.layering.delete(key);
    render();
    if ($('layeringDialog').open) syncLayering();
    sweepServerCopies();
  }
}

function applyLayering() {
  if (layering.session !== runtime.session || !overallFor(layering.key)) { $('layeringDialog').close(); toast('地图已更新，分层结果已丢弃', 'info'); return; }
  const chosen = layering.results.filter(item => item.destination !== 'skip');
  if (!chosen.length) return;
  for (const item of chosen) setLayerImage(item.destination, layering.key, item.entry);
  // Applied entries now belong to the project; only the skipped ones are released on close.
  layering.results = layering.results.filter(item => item.destination === 'skip');
  state.activeLayer = chosen[0].destination;
  state.selectedKey = layering.key;
  $('layeringDialog').close();
  markDirty();
  render();
  toast(`已将 ${chosen.length} 张分层图片应用到${layeringLabel(layering.key)}`, 'success');
}

function discardLayeringResults() {
  layering.results.forEach(item => releaseImage(item.entry));
  layering.results = [];
}

$('layeringDialog').addEventListener('close', () => { layering.controller?.abort(); discardLayeringResults(); });
$('layeringDialog').addEventListener('input', event => {
  const row = event.target.closest('[data-ms-layering-row]');
  if (!row) return;
  layering.rows[Number(row.dataset.msLayeringRow)] = row.value;
  const plan = currentLayeringPlan();
  $('layeringStartBtn').disabled = layering.running || !plan.length;
  $('layeringStartBtn').querySelector('span').textContent = plan.length ? `开始分层（${plan.length} 次生成）` : '开始分层';
});
$('layeringDialog').addEventListener('change', event => {
  const select = event.target.closest('[data-ms-layering-dest]');
  if (!select) return;
  layering.results[Number(select.dataset.msLayeringDest)].destination = select.value;
  renderLayeringResults();
});

// ---------------------------------------------------------------- actions
let pendingUpload = null; // { key, layer } waiting for the file chooser

function setSelected(key) {
  if (state.selectedKey === key) return;
  state.selectedKey = key;
  render();
  markSettingsDirty();
}

function expandNotice(added) {
  toast(added ? `已扩展 ${added} 个空框` : '周边已有空框或图片，无需扩展', added ? 'success' : 'info');
}

/** Download the transparent overlap template for a tile: the finished neighbours drawn where they overlap it. */
async function downloadTemplate(key) {
  const tile = tileOf(key);
  if (!tile || !state.source) return;
  try {
    const { blob, count } = await templateBlob(key, tile);
    if (!count) { toast('周边没有可用于生成重叠像素的已完成图片', 'info'); return; }
    downloadBlob(blob, `${projectName()}_${safeName(key)}_overlap_template.png`);
    toast('模板已下载', 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}

async function handleAction(action, target) {
  const key = target.dataset.msKey || state.selectedKey;
  // "tile-layer:surface" style actions carry their argument after the colon.
  const [name, arg] = action.split(':');
  switch (name) {
    case 'pick-source': $('sourceInput').click(); break;
    case 'pick-project': $('projectInput').click(); break;
    case 'pick-append': $('appendInput').click(); break;
    case 'save-project': await saveProject(); break;
    case 'close-auto': $('autoDialog').close(); break;
    case 'run-auto': $('autoDialog').close(); await autoExpand(); break;
    case 'auto-expand': toggleAutoExpand(); break;
    case 'open-cache': refreshCacheInfo(); $('cacheDialog').showModal(); break;
    case 'close-cache': $('cacheDialog').close(); break;
    case 'open-help': $('helpDialog').showModal(); break;
    case 'close-help': $('helpDialog').close(); break;
    case 'reset-project': {
      if (await confirmDialog({ title: '清空项目？', message: '当前项目和本地缓存都会被清除，此操作不可恢复。建议先保存状态。', confirmText: '清空', tone: 'danger' }) !== 'confirm') break;
      $('cacheDialog').close();
      stopGeneration(); resetState(); await cache.clear().catch(() => {}); render(); setLeaveGuard(false); refreshCacheInfo(); break;
    }
    case 'clear-cache': {
      if (await confirmDialog({ title: '清除本地缓存？', message: '只清除浏览器里的自动缓存，不影响当前页面中的项目。清除后刷新页面将无法自动恢复。', confirmText: '清除', tone: 'danger' }) !== 'confirm') break;
      await cache.clear().catch(error => toast(errorText(error), 'error'));
      refreshCacheInfo(); toast('本地缓存已清除，当前页面数据仍保留', 'success'); break;
    }
    case 'open-generate': openGenerate(); break;
    case 'close-generate': closeGenerate(); break;
    case 'pick-perspective': state.perspective = target.dataset.msValue; $('perspectiveSelect').value = state.perspective; renderSegments(); markDirty(); break;
    case 'pick-ratio': generateState.ratio = target.dataset.msValue; syncGenerateForm(); break;
    case 'open-layout': openLayoutEditor(); break;
    case 'clear-layout': generateState.layout = null; syncGenerateForm(); break;
    case 'redo-generate': discardGenerated(); $('generateStatus').textContent = ''; syncGenerateForm(); break;
    case 'run-base-generate': await runBaseGenerate(); break;
    case 'use-base-generate': await useBaseGenerate(); break;
    case 'fit': fitView(); break;
    case 'toggle-borders': state.hideBorders = !state.hideBorders; render(); markSettingsDirty(); break;
    case 'toggle-cards': state.hideCards = !state.hideCards; render(); break;
    case 'toggle-tile-image': state.hiddenTiles[key] = !state.hiddenTiles[key]; render(); markSettingsDirty(); break;
    case 'set-layer': state.activeLayer = target.dataset.msLayer; render(); markSettingsDirty(); break;
    case 'select-tile': setSelected(key); break;
    case 'tile-expand': expandNotice(expandFrom(key)); render(); markDirty(); break;
    case 'tile-template': await downloadTemplate(key); break;
    case 'tile-generate': openTileDialog(key); break;
    case 'close-tile-prompt': $('tileDialog').close(); break;
    case 'run-tile-prompt': await runTileDialog(); break;
    case 'open-tile-layout': openTileLayout(); break;
    case 'toggle-tile-style': toggleTileStyle(); break;
    case 'pick-tile-style': pickTileStyle(target.dataset.msValue); break;
    case 'pick-tile-perspective': state.perspective = target.dataset.msValue; $('perspectiveSelect').value = state.perspective; syncTileDialog(); markDirty(); break;
    case 'tile-generate-layers': if (guardGeneration()) await generateLayers(key); break;
    case 'tile-layer-download': {
      const item = imageFor(key, state.activeLayer);
      if (item) downloadBlob(item.blob, `${projectName()}_${safeName(key)}_${state.activeLayer}.png`);
      break;
    }
    case 'tile-layer-remove': {
      if (await confirmDialog({ title: `卸载${LAYER_LABELS[state.activeLayer]}？`, message: '只清除该图块这一层的图片，整体层和其他图层不变。', confirmText: '卸载', tone: 'danger' }) !== 'confirm') break;
      removeLayerImage(state.activeLayer, key); render(); markDirty(); break;
    }
    case 'toggle-overlay': state.overlay = !state.overlay; render(); break;
    case 'tile-layering': openLayering(key); break;
    case 'open-settings': openSettings(); break;
    case 'close-settings': $('settingsDialog').close(); break;
    case 'save-settings': saveSettings(); break;
    case 'reset-expand-prompt': $('settingsExpand').value = EXPAND_PROMPT; break;
    case 'reset-layer-prompt': $(`settingsLayer-${target.dataset.msValue}`).value = DEFAULT_LAYER_PROMPTS[target.dataset.msValue] ?? ''; break;
    case 'close-layering': $('layeringDialog').close(); break;
    case 'pick-layering-preset': layering.preset = target.dataset.msValue; syncLayering(); break;
    case 'start-layering': case 'retry-layering': await runLayering(); break;
    case 'apply-layering': applyLayering(); break;
    case 'tile-upload': pendingUpload = { key, layer: state.activeLayer }; $('tileInput').click(); break;
    case 'tile-remove': {
      if (await confirmDialog({ title: '卸载图块图片？', message: '该图块的图片及其分层、羽化设置将被清除，空框保留。', confirmText: '卸载', tone: 'danger' }) !== 'confirm') break;
      releaseImage(state.tileImages[key]); delete state.tileImages[key]; delete state.feathers[key];
      DERIVED_LAYERS.forEach(layer => removeLayerImage(layer, key));
      forgetFeather(key); render(); markDirty(); break;
    }
    case 'tile-delete': removeEmptyTile(key); render(); markDirty(); break;
    case 'stop': stopGeneration(); break;
    case 'generate-layer-all': {
      if (!guardGeneration()) break;
      const plan = layerGenerationPlan(prompts.layers);
      // A tile is done when every planned layer exists; tiles missing any of them are regenerated in full.
      const keys = Object.keys(allTiles()).filter(k => hasOverall(k) && plan.some(item => !imageFor(k, item.layer)));
      if (!keys.length) { toast('所有图块都已有分层', 'info'); break; }
      if (await confirmDialog({ title: '批量分层生成？', message: `将为 ${keys.length} 个图块各发 1 次请求，一次生成${plan.map(item => item.label).join('、')}，共 ${keys.length} 次计费。已有的分层图片会被替换。`, confirmText: '开始' }) !== 'confirm') break;
      runtime.auto = { running: true, stop: false }; updateTaskInfo();
      let failed = 0;
      try {
        await runWithLimit(keys, concurrency(), async k => {
          try { await generateLayers(k, { silent: true }); } catch (error) { failed++; handleGenerationError(error); }
        });
      } finally { runtime.auto = { running: false, stop: false }; updateTaskInfo(); }
      toast(failed ? `完成，${failed} 个图块失败` : '分层已全部生成', failed ? 'error' : 'success'); break;
    }
    case 'export-png': await exportPng(); break;
    case 'export-layers': await exportLayersZip(); break;
    case 'export-psd': await exportPsd(); break;
    default: break;
  }
}

document.addEventListener('click', event => {
  const target = event.target.closest('[data-ms-action]');
  if (!target || target.disabled) return;
  event.preventDefault();
  Promise.resolve(handleAction(target.dataset.msAction, target)).catch(error => toast(errorText(error), 'error'));
});

// Feather: left click raises a side by 5%, right click lowers it.
function nudgeFeather(key, side, delta) {
  const next = normalizeFeather(state.feathers[key]);
  next[side] = clamp(next[side] + delta, 0, MAX_FEATHER);
  state.feathers[key] = next;
  render();
  markSettingsDirty();
}
stageEl.addEventListener('click', event => {
  const button = event.target.closest('[data-ms-feather]');
  if (button) { event.stopPropagation(); nudgeFeather(button.dataset.msKey, button.dataset.msFeather, FEATHER_STEP); }
});
stageEl.addEventListener('contextmenu', event => {
  const button = event.target.closest('[data-ms-feather]');
  if (button) { event.preventDefault(); event.stopPropagation(); nudgeFeather(button.dataset.msKey, button.dataset.msFeather, -FEATHER_STEP); }
});

// Tile selection and pan/zoom on the canvas. Middle/right button pans; a left click selects the tile under the cursor.
let drag = null;
viewportEl.addEventListener('pointerdown', event => {
  if (event.target.closest('[data-ms-card]') || event.target.closest('.ms-empty button')) return;
  const panning = event.button === 1 || event.button === 2;
  drag = { x: event.clientX, y: event.clientY, panX: state.pan.x, panY: state.pan.y, moved: false, panning };
  viewportEl.setPointerCapture(event.pointerId);
  if (panning) { viewportEl.classList.add('is-panning'); event.preventDefault(); }
});
viewportEl.addEventListener('pointermove', event => {
  if (!drag) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
  if (drag.panning) {
    state.pan = { x: drag.panX + dx, y: drag.panY + dy };
    applyTransform();
  }
});
viewportEl.addEventListener('pointerup', event => {
  if (!drag) return;
  const wasClick = !drag.moved && !drag.panning && event.button === 0;
  drag = null;
  viewportEl.classList.remove('is-panning');
  if (wasClick) {
    const hit = document.elementsFromPoint(event.clientX, event.clientY).find(el => el.dataset?.msTile);
    if (hit) setSelected(hit.dataset.msTile);
    else if (state.selectedKey) { state.selectedKey = ''; render(); }
  } else markSettingsDirty();
});
viewportEl.addEventListener('contextmenu', event => event.preventDefault());
viewportEl.addEventListener('wheel', event => {
  event.preventDefault();
  const box = viewportEl.getBoundingClientRect();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.height : 1;
  zoomAt(Math.exp(-event.deltaY * unit * 0.0015), event.clientX - box.left, event.clientY - box.top);
}, { passive: false });
window.addEventListener('resize', () => { if (state.source) applyTransform(); });

$('sourceInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; importSource(file); });
$('projectInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; loadProject(file); });
$('appendInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; appendProject(file); });
$('tileInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; if (pendingUpload) uploadTileImage(pendingUpload.key, file, pendingUpload.layer); });
viewportEl.addEventListener('dragover', event => event.preventDefault());
viewportEl.addEventListener('drop', event => {
  event.preventDefault();
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  const hit = document.elementsFromPoint(event.clientX, event.clientY).find(el => el.dataset?.msTile);
  const key = hit?.dataset.msTile;
  if (state.source && key && (state.activeLayer !== 'overall' || key !== CENTER_KEY)) uploadTileImage(key, file, state.activeLayer);
  else importSource(file);
});

$('modelSelect').addEventListener('change', event => { runtime.modelId = event.target.value; });
$('perspectiveSelect').addEventListener('change', event => { if (!state.source && event.target.value) generateState.perspective = event.target.value; });
$('batchSelect').addEventListener('change', event => { state.batch = concurrencyOf(event.target.value); markSettingsDirty(); });
$('hOverlap').addEventListener('input', event => { state.hOverlap = Number(event.target.value); $('hOverlapValue').textContent = `${state.hOverlap}%`; markSettingsDirty(); });
$('vOverlap').addEventListener('input', event => { state.vOverlap = Number(event.target.value); $('vOverlapValue').textContent = `${state.vOverlap}%`; markSettingsDirty(); });

// Providers changed in API settings: refresh the model list.
try {
  const channel = new BroadcastChannel('studio-api');
  channel.addEventListener('message', () => initModels());
} catch { /* BroadcastChannel unavailable */ }

// Leave guard: confirm before the shell switches away from a project with content.
window.addEventListener('message', async event => {
  const message = event.data || {};
  if (message.type === 'page-leave-check' && message.from === 'map-stitch') {
    const stay = state.source && runtime.dirty
      ? (await confirmDialog({ title: '离开「地图扩展」？', message: '有尚未保存的修改。本地缓存会保留，但建议先「保存状态」。', confirmText: '离开' })) !== 'confirm'
      : false;
    if (stay) return;
    window.parent.postMessage({ type: 'page-leave-allow', from: 'map-stitch', target: message.target }, '*');
  }
});
window.addEventListener('beforeunload', event => { if (state.source && runtime.dirty) { event.preventDefault(); event.returnValue = ''; } });

// ---------------------------------------------------------------- boot
async function restoreFromCache() {
  try {
    const blob = await cache.read();
    if (!blob) return;
    // Settings changed after the last image save (a feather click, panning …) are in the light record.
    const settings = await cache.readSettings().catch(() => null);
    await applyProject(mergeLightSettings(await unpackProject(blob), settings));
    fitView();
    toast('已从本地缓存恢复上次的项目', 'success');
  } catch (error) {
    toast(`本地缓存恢复失败：${errorText(error)}`, 'error');
  }
}

(async function boot() {
  initRanges();
  syncControls();
  render();
  refreshIcons();
  updateTaskInfo();
  await Promise.all([initModels(), restoreFromCache(), refreshCacheInfo()]);
  render();
  // Sweep leftovers from a previous visit (refresh, crash, lost connection). Not awaited.
  sweepServerCopies();
})();
