import { createStagePreview } from './stage-preview.js';
import { createIcons, icons } from 'lucide';
import '@tailwindcss/browser';
import 'virtual:mediaforge-theme';
import '../styles/fonts.css';
import '../pages/map-stitch/page.css';
import { confirmDialog, showToast } from '../components/wf-feedback.js';
import {
  CENTER_KEY, CENTER_TILE, FEATHER_STEP, MAX_FEATHER, MAX_EXPORT_PIXELS, MAX_SOURCE_BYTES, MAX_SOURCE_PIXELS,
  boundsOf, canMoveInStack, expansionTilesFrom, featherSidesWithBackdrop, isOutwardExpansionTile, keyOf, labelForTile, moveInStack, normalizeFeather, normalizeStackOrder, hasFeather, rankExpansionTiles, templateLayers, tileRect, toneForTile,
} from './geometry.js';
import {
  baseName, canvasToBlob, createCanvas, downloadBlob, featheredCanvas, loadImage, releaseImage, renderTemplate, safeName, shrinkReference, styleReferenceBlob,
} from './compose.js';
import { layeredPsdBlob } from './psd.js';
import { createZip } from './zip.js';
import { cache, lightSettings, mergeLightSettings, packProject, unpackProject } from './project.js';
import {
  CUSTOM_LAYER_COUNT, DEFAULT_LAYER_PROMPTS, DERIVED_LAYERS, LAYERING_PRESETS, LAYERS, LAYER_LABELS, LAYER_SHORT, PRESET_HINTS, PRESET_LAYERS, layerGenerationPlan, layerGenerationPrompt, layeringPlan, loadPromptSettings, savePromptSettings,
  MAX_MEMORY_LIMIT_MB, MIN_MEMORY_LIMIT_MB, loadMemoryLimit, saveMemoryLimit,
} from './layers.js';
import {
  ASPECT_RATIOS, DEFAULT_RATIO, DEFAULT_RESOLUTION, EXPAND_PROMPT, GenerationAborted, MAX_ART_STYLE_LENGTH, MAX_STYLE_REFERENCES, MAP_IMAGE_FORMATS, PERSPECTIVES, aspectOf, basePrompt, expandPrompt, fetchResult,
  fetchResults, generateImage, loadImageModels, mapImageFormat, releaseReferences, releaseResult, tilePrompt, uploadReference,
} from './generation.js';
import { flush as flushCleanup } from './cleanup.js';
import { createLayoutEditor } from './layout-editor.js';
import { drawLayout, layoutPrompt, layoutSize } from './layout-model.js';
import { initRanges, paintRange } from './range.js';

const $ = id => document.getElementById(id);
const refreshIcons = (root = document) => createIcons({ icons, root });
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 8;
let memoryLimitMb = loadMemoryLimit();   // 默认 4096 MB
const AUTOSAVE_DELAY = 1500;

// ---------------------------------------------------------------- state
const state = {
  source: null,            // loaded image entry for the centre tile
  tiles: {},               // key -> {x,y,w,h} for every non-centre tile frame
  tileImages: {},          // key -> loaded entry (finished overall-layer image)
  layerImages: {},         // layer -> key -> loaded entry
  feathers: {},            // key -> {top,right,bottom,left} in percent
  stackOrder: [],          // tile keys, bottom first: the later, the higher (see stackKeys)
  showLevels: false,       // 「层级显示」: hide the cards and print each tile's level number instead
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
  perspective: null,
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

/**
 * The stacking order, bottom first, always reconciled with the tiles that exist: tiles created since
 * the last move (扩展, 自动扩图) go below the existing stack. The centre image defaults to the top.
 */
function stackKeys() {
  const keys = Object.keys(allTiles());
  const order = normalizeStackOrder(state.stackOrder, keys);
  if (order.length !== state.stackOrder.length || order.some((key, i) => key !== state.stackOrder[i])) state.stackOrder = order;
  return state.stackOrder;
}

/** [key, tile] pairs bottom to top; with `layer`, only tiles that have an image in that layer. */
function stackedTiles(layer = null) {
  return stackKeys().filter(key => !layer || imageFor(key, layer)).map(key => [key, tileOf(key)]);
}

/** Level of a tile among the drawn ones (1 = bottom). Tiles without any image have no level. */
const hasAnyLayer = key => LAYERS.some(layer => imageFor(key, layer));
function levelOf(key) {
  const drawn = stackKeys().filter(hasAnyLayer);
  const at = drawn.indexOf(key);
  return at < 0 ? 0 : at + 1;
}

/**
 * Sides of a tile whose feather can show something: needs a lower tile with an image in the overall
 * layer under that side's strip. Feathering is a property of the overall image, so only it counts.
 */
function featherSides(key) {
  return featherSidesWithBackdrop(stackKeys(), allTiles(), hasOverall, key);
}

/** 图层往上 / 往下: swap with the neighbouring tile that has an image in the current layer. */
function moveTile(key, direction) {
  const has = item => Boolean(imageFor(item, state.activeLayer));
  const next = moveInStack(stackKeys(), has, key, direction);
  if (next === state.stackOrder) return false;
  state.stackOrder = next;
  render();
  markSettingsDirty();
  return true;
}
const canMoveTile = (key, direction) => canMoveInStack(stackKeys(), item => Boolean(imageFor(item, state.activeLayer)), key, direction);

/** Finished image of a tile for a layer. The overall layer of the centre is the source image. */
function imageFor(key, layer = state.activeLayer) {
  if (layer === 'overall') return key === CENTER_KEY ? state.source : state.tileImages[key] || null;
  return state.layerImages[layer]?.[key] || null;
}
const overallFor = key => imageFor(key, 'overall');
const hasOverall = key => Boolean(overallFor(key));
const sourceFormat = () => mapImageFormat(state.source?.width, state.source?.height);

function requireSourceFormat() {
  const format = sourceFormat();
  if (!format) throw new Error('主图尺寸不符合 Banana3 的 4K 或 8K 画幅，请查看使用说明并重新导入主图');
  return format;
}

function confirmExpansionPerspective(value) {
  if (state.perspective) return true;
  if (!PERSPECTIVES.some(item => item.value === value)) {
    toast('请先选择扩图视角', 'error');
    return false;
  }
  state.perspective = value;
  render();
  markDirty();
  return true;
}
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
const sidebarEl = document.querySelector('.ms-float-actions');
const leftToolsEl = document.querySelector('.ms-left-tools');
const memoryCardEl = $('memoryCard');

const updateStagePreview = createStagePreview();
const stageImages = [];
let originalDisplay = localStorage.getItem('map-stitch-display-quality') === 'original';
let previewTimer;
let wheelFrame;
let featherBeforeRender;
const originalFeatherJobs = [];

function stageImageAttribute(key, layer, entry, rect, feather, originalUrl) {
  const identity = escapeHtml(JSON.stringify([layer, key, entry.url]));
  const attribute = `data-stage-image="${identity}"`;
  if (originalDisplay) return `${attribute} src="${originalUrl()}"`;
  const index = stageImages.push({ entry, rect, feather }) - 1;
  return `${attribute} data-preview-index="${index}"`;
}

function refreshStagePreviews(upgrade = false) {
  const items = [];
  let upgradeBudget = 32 * 1024 * 1024;
  const viewportWidth = viewportEl.clientWidth;
  const viewportHeight = viewportEl.clientHeight;
  for (const image of stageEl.querySelectorAll('[data-preview-index]')) {
    const item = stageImages[Number(image.dataset.previewIndex)];
    const { rect } = item;
    const x = state.pan.x + rect.left * state.zoom;
    const y = state.pan.y + rect.top * state.zoom;
    const width = rect.width * state.zoom;
    const height = rect.height * state.zoom;
    const visible = x + width > 0 && y + height > 0 && x < viewportWidth && y < viewportHeight;
    const pixels = Math.max(width, height) * devicePixelRatio;
    const target = pixels > 2048 ? 4096 : 2048;
    const size = upgrade && visible && pixels > 1024 && target ** 2 <= upgradeBudget ? target : 1024;
    if (size > 1024) upgradeBudget -= size ** 2;
    items.push({ ...item, image, size });
  }
  return updateStagePreview(items);
}

function scheduleStagePreviews() {
  clearTimeout(previewTimer);
  if (!originalDisplay && !featherBeforeRender) previewTimer = setTimeout(() => refreshStagePreviews(true), 150);
}

function applyTransform() {
  stageEl.style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})`;
  stageEl.style.setProperty('--ms-zoom', String(state.zoom));
  positionSelectedCard();
  scheduleStagePreviews();
}

function positionSelectedCard() {
  const card = stageEl.querySelector('.ms-card-slot.is-selected > [data-ms-card]');
  if (!card) return;
  const viewport = viewportEl.getBoundingClientRect();
  const right = Math.min(viewport.right, sidebarEl.getBoundingClientRect().left);
  const tile = card.parentElement.getBoundingClientRect();
  const visible = tile.left < right && tile.right > viewport.left
    && tile.top < viewport.bottom && tile.bottom > viewport.top;
  card.style.visibility = visible ? '' : 'hidden';
  if (!visible) return;

  const { width, height } = card.getBoundingClientRect();
  const inset = 8;
  const centerX = tile.left + tile.width / 2;
  const centerY = tile.top + tile.height / 2;
  const minX = viewport.left + width / 2 + inset;
  const maxX = right - width / 2 - inset;
  const minY = viewport.top + height / 2 + inset;
  const maxY = viewport.bottom - height / 2 - inset;
  let x = clamp(centerX, minX, Math.max(minX, maxX));
  let y = clamp(centerY, minY, Math.max(minY, maxY));
  const tools = leftToolsEl.getBoundingClientRect();
  const memory = memoryCardEl.getBoundingClientRect();
  const above = Math.min(tools.top, memory.top) - height / 2 - inset;
  const beside = Math.max(tools.right, memory.right) + width / 2 + inset;
  if (x < beside && y > above) {
    const canMoveAbove = above >= minY;
    const canMoveBeside = beside <= maxX;
    if (canMoveAbove && (!canMoveBeside || y - above <= beside - x)) y = above;
    else if (canMoveBeside) x = beside;
  }
  card.style.left = `calc(50% + ${(x - centerX) / state.zoom}px)`;
  card.style.top = `calc(50% + ${(y - centerY) / state.zoom}px)`;
}

const layersBusy = key => runtime.busy.has(`layers:${key}`) || runtime.layering.has(key);
const isBusy = key => runtime.busy.has(`overall:${key}`) || layersBusy(key);
const busyText = key => runtime.taskStatus.get(`layers:${key}`) || runtime.taskStatus.get(`overall:${key}`) || '';

/** Cross-shaped feather controls: left click raises a side by 5%, right click lowers it. */
function featherControls(key) {
  const feather = featherBeforeRender ? normalizeFeather(featherBeforeRender[key]) : featherFor(key);
  const k = escapeHtml(key);
  const open = featherSides(key);
  // A side with nothing under it cannot show anything, so it cannot be changed. A value set earlier
  // stays (and can still be lowered to 0) so a reorder never traps a feather the user can't undo.
  const btn = (side, arrow) => {
    const stuck = !open[side] && feather[side] === 0;
    const title = open[side] ? '左键增加羽化，右键减少羽化' : feather[side] > 0 ? '这一边下方没有可露出的图片；右键可减少已设置的羽化' : '这一边下方没有可露出的图片，羽化不会有任何效果';
    return `<button type="button" class="ms-feather-btn ms-feather-${side}" data-ms-feather="${side}" data-ms-key="${k}" data-ms-open="${open[side] ? 1 : 0}" title="${title}" ${stuck ? 'disabled' : ''}>${arrow} ${feather[side]}%</button>`;
  };
  return `<div class="ms-feather">
    ${btn('top', '↑')}${btn('left', '←')}
    <div class="ms-feather-mid">
      <button type="button" class="ms-feather-borders" data-ms-action="toggle-borders" aria-pressed="${state.hideBorders}">不显示边框</button>
    </div>
    ${btn('right', '→')}${btn('bottom', '↓')}
  </div>`;
}

/** Card shown on the selected tile. Centre actions operate on the source map. */
function actionsHtml(key) {
  const k = escapeHtml(key);
  const busy = isBusy(key);
  const done = hasOverall(key);
  const center = key === CENTER_KEY;
  const btn = (action, label, { primary = false, disabled = false, danger = false } = {}) =>
    `<button type="button" class="ms-act-btn${primary ? ' is-primary' : ''}${danger ? ' is-danger' : ''}" data-ms-action="${action}" data-ms-key="${k}" ${disabled ? 'disabled' : ''}>${label}</button>`;
  const centerRows = [
    btn('pick-source', '上传', { disabled: busy }),
    btn('download-source', '下载', { primary: true }),
    btn('open-generate', 'AI生成', { disabled: busy }),
    btn('tile-expand', '扩展'),
    btn('tile-layering', '分层生产', { disabled: busy }),
  ];
  const rows = state.activeLayer === 'overall' && center ? centerRows : state.activeLayer === 'overall'
    ? [
      btn('tile-upload', '上传', { disabled: busy }),
      ...(done ? [btn('tile-layer-download', '下载结果', { primary: true })] : []),
      btn('tile-template', '下载模板', { primary: !done, disabled: busy }),
      btn('tile-generate', busy ? '生成中…' : 'AI生成', { disabled: busy }),
      ...(done
        ? [btn('tile-expand', '扩展'), btn('tile-layering', '分层生产', { disabled: busy }), btn('tile-remove', '卸载图片', { danger: true })]
        : [btn('tile-delete', '删除空框', { danger: true })]),
    ]
    : layerButtons(key, btn);
  const hasImage = state.overlay ? LAYERS.some(layer => imageFor(key, layer)) : Boolean(imageFor(key));
  if (hasImage) rows.push(btn('toggle-tile-image', state.hiddenTiles[key] ? '显示图片' : '隐藏图片'));
  // 图层往上 / 往下: only tiles that have an image in the current layer take part in the order.
  const inLayer = Boolean(imageFor(key, state.activeLayer));
  if (inLayer && !state.overlay) rows.push(stackButtons(key));
  // Every tile, the centre image included, can be feathered: when it is raised above its neighbours its
  // edge is the one that needs softening.
  const feather = done && state.activeLayer === 'overall' ? featherControls(key) : '';
  return `<div class="ms-tile-actions${feather ? ' is-wide' : ''}" data-ms-card>${rows.join('')}${feather}</div>`;
}

/** The two small order buttons of a card: 往上 covers the neighbouring image, 往下 goes under it. */
function stackButtons(key) {
  const k = escapeHtml(key);
  const level = levelOf(key);
  const one = (direction, icon, title) =>
    `<button type="button" class="ms-act-btn ms-stack-btn" data-ms-action="tile-stack-${direction}" data-ms-key="${k}" title="${title}" aria-label="${title}" ${canMoveTile(key, direction) ? '' : 'disabled'}><i data-lucide="${icon}" class="w-4 h-4"></i></button>`;
  return `<div class="ms-stack-row">${one('up', 'arrow-up', '图层往上：覆盖相邻图片')}<span class="ms-stack-level" title="当前叠放层级（1 为最底层）">第 ${level} 层</span>${one('down', 'arrow-down', '图层往下：置于相邻图片下方')}</div>`;
}

/**
 * Buttons for a derived layer (地表 / 蒙版 / 其他层): upload, download and unload that layer, and
 * the same 分层生产 dialog as the overall tile.
 */
function layerButtons(key, btn) {
  const layer = state.activeLayer;
  const short = LAYER_SHORT[layer];
  const has = Boolean(imageFor(key, layer));
  const busy = layersBusy(key);
  return [
    btn('tile-upload', `上传${short}`, { disabled: busy }),
    ...(has ? [btn('tile-layer-download', `下载${short}`)] : []),
    btn('tile-layering', '分层生产', { primary: true, disabled: busy || !hasOverall(key) }),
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

function updateBorderControls() {
  viewportEl.classList.toggle('ms-hide-borders', state.hideBorders);
  const button = $('bordersBtn');
  button.title = state.hideBorders ? '显示边框' : '隐藏边框';
  button.setAttribute('aria-pressed', String(!state.hideBorders));
  const icon = state.hideBorders ? 'square-dashed' : 'square';
  if (button.dataset.icon !== icon) {
    button.dataset.icon = icon;
    button.innerHTML = `<i data-lucide="${icon}" class="w-4 h-4"></i>`;
    refreshIcons(button);
  }
  stageEl.querySelectorAll('.ms-feather-borders').forEach(button => {
    button.setAttribute('aria-pressed', String(state.hideBorders));
  });
}

function replaceStageContent(html) {
  const previous = new Map([...stageEl.querySelectorAll('[data-stage-image]')]
    .map(image => [image.dataset.stageImage, image]));
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const next of template.content.querySelectorAll('[data-stage-image]')) {
    const image = previous.get(next.dataset.stageImage);
    if (!image) continue;
    // Keep the loaded image visible while the new quality or feathered preview is prepared.
    delete image.dataset.previewRequest;
    delete image.dataset.previewIndex;
    for (const attribute of [...image.attributes]) {
      if (attribute.name !== 'src' && attribute.name !== 'data-preview-shown') image.removeAttribute(attribute.name);
    }
    for (const attribute of next.attributes) {
      if (image.getAttribute(attribute.name) !== attribute.value) image.setAttribute(attribute.name, attribute.value);
    }
    next.replaceWith(image);
  }
  stageEl.replaceChildren(template.content);
}

function render(waitForImages = false) {
  stageImages.length = 0;
  originalFeatherJobs.length = 0;
  $('displayQualityBtn').setAttribute('aria-pressed', String(originalDisplay));
  const info = stageInfo();
  $('emptyHint').classList.toggle('hidden', Boolean(info));
  $('perspectiveSelect').disabled = Boolean(info);
  $('perspectiveSelect').value = info ? state.perspective || '' : generateState.perspective;
  const sourceAction = $('sourceActionBtn');
  const action = info ? 'reset-project' : 'pick-source';
  if (sourceAction.dataset.msAction !== action) {
    sourceAction.dataset.msAction = action;
    $('importLabel').textContent = info ? '清空画布' : '导入图片';
    sourceAction.firstElementChild.outerHTML = `<i data-lucide="${info ? 'trash-2' : 'upload'}" class="w-4 h-4"></i>`;
    refreshIcons(sourceAction);
  }
  document.querySelectorAll('[data-ms-need="source"]').forEach(el => { el.disabled = !info; });
  updateTaskInfo();
  updateBorderControls();
  // The eye button (bottom left) shows or hides every tile card, as on the original page.
  const eye = $('eyeBtn');
  const eyeText = state.hideCards ? '显示全部卡片' : '隐藏全部卡片';
  eye.setAttribute('aria-pressed', String(state.hideCards));
  eye.title = eyeText;
  eye.setAttribute('aria-label', eyeText);
  const eyeIcon = `<i data-lucide="${state.hideCards ? 'eye' : 'eye-off'}" class="w-4 h-4"></i>`;
  eye.innerHTML = eyeIcon;
  refreshIcons(eye);
  const levels = $('levelsBtn');
  levels.setAttribute('aria-pressed', String(state.showLevels));
  levels.title = state.showLevels ? '返回操作卡片' : '显示叠放层级';
  levels.setAttribute('aria-label', levels.title);
  // The eye button has nothing to hide while the numbers replace the cards.
  eye.disabled = !info || state.showLevels;
  renderLayerTabs();
  const layerAll = $('layerAllBtn');
  layerAll.classList.toggle('hidden', !info || state.activeLayer === 'overall');
  layerAll.textContent = '全部分层生成';
  if (!info) {
    stageEl.innerHTML = '';
    updateStagePreview([]);
    stageEl.style.width = '0px';
    stageEl.style.height = '0px';
    updateStats();
    return;
  }
  stageEl.style.width = `${info.width}px`;
  stageEl.style.height = `${info.height}px`;
  const parts = state.overlay ? [overlayHtml(info)] : [];
  // Bottom to top in the stacking order. Selecting a tile does not move it: its card lives in a
  // separate layer above every tile (see `cards` below), so the card is never covered by a neighbour
  // while the tile keeps exactly the level the order gives it.
  const entries = stackedTiles();
  const stackIndex = Object.fromEntries(stackKeys().map((key, i) => [key, i]));
  const cards = [];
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
      const applyFeather = state.activeLayer === 'overall' && hasFeather(feather);
      const source = stageImageAttribute(key, state.activeLayer, entry, rect, applyFeather ? feather : {}, () =>
        applyFeather ? featheredUrl(key, entry, rect, feather) : entry.url);
      image = `<img class="ms-tile-img" data-ms-layer-img="${state.activeLayer}" ${source} alt="" draggable="false">`;
    }
    let overlay = '';
    if (state.showLevels) {
      // 层级显示: no cards, one big number per drawn tile (an empty frame shows a dash).
      const level = levelOf(key);
      overlay = `<div class="ms-level-badge${level ? '' : ' is-empty'}" data-ms-level="${level}">${level || '—'}</div>`;
    } else if (!state.hideCards) {
      overlay = selected ? actionsHtml(key) : labelHtml(key, tile);
    }
    // Tiles with an image sit above the empty frames, each group in stacking order (as on the original page).
    const z = (stackIndex[key] ?? 0) + (entry || layered ? entries.length : 0);
    parts.push(`<div class="${classes}" data-ms-tile="${escapeHtml(key)}" style="left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;z-index:${z}"><div class="ms-tile-clip">${image}</div></div>`);
    // The slot has the tile's box and colour but ignores the mouse; only the card in it takes clicks.
    if (overlay) {
      const tone = center ? 'is-center' : `tone-${toneForTile(tile)}`;
      cards.push(`<div class="ms-card-slot ${tone}${selected ? ' is-selected' : ''}" data-ms-slot="${escapeHtml(key)}" style="left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px">${overlay}</div>`);
    }
  }
  if (cards.length) parts.push(`<div class="ms-cards">${cards.join('')}</div>`);
  replaceStageContent(parts.join(''));
  const previews = refreshStagePreviews(true);
  if (stageEl.querySelector('[data-lucide]')) refreshIcons(stageEl);
  updateStats();
  applyTransform();
  if (waitForImages) {
    const images = [...stageEl.querySelectorAll('[data-stage-image]')];
    return Promise.all([previews, ...originalFeatherJobs]).then(results => {
      if (results.includes(false)) throw new Error('羽化预览生成失败');
      return Promise.all(images.map(image => {
        if (image.dataset.previewRequest && image.dataset.previewRequest !== image.dataset.previewShown) {
          throw new Error('羽化预览生成失败');
        }
        return image.decode();
      }));
    });
  }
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
  const tiles = stackedTiles();
  const layers = LAYERS.map(layer => {
    const items = tiles.map(([key, tile]) => {
      const item = imageFor(key, layer);
      if (!item || state.hiddenTiles[key]) return '';
      const rect = tileRect(tile, info);
      const feather = featherFor(key);
      const source = stageImageAttribute(key, layer, item, rect, feather, () =>
        hasFeather(feather) ? featheredUrl(key, item, rect, feather, layer) : item.url);
      return `<img class="ms-overlay-tile" data-ms-overlay-tile="${escapeHtml(key)}" ${source} alt="" draggable="false" style="left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px">`;
    }).join('');
    return `<div class="ms-overlay-layer" data-ms-overlay-layer="${layer}">${items}</div>`;
  }).join('');
  return `<div class="ms-overlay" aria-label="全图层叠加预览">${layers}</div>`;
}

// Retain the previous preview until the replacement is encoded.
const featherCache = new Map();
let originalFeatherQueue = Promise.resolve();

function featheredUrl(key, entry, rect, feather, layer = 'overall') {
  const id = `${entry.url}|${Math.round(rect.width)}|${Math.round(rect.height)}|${feather.top}|${feather.right}|${feather.bottom}|${feather.left}`;
  const cacheKey = `${layer}|${key}`;
  const cached = featherCache.get(cacheKey);
  if (cached?.id === id) {
    if (cached.job) originalFeatherJobs.push(cached.job);
    return cached.url || entry.url;
  }
  // Only a preview of the same source image is a fair stand-in; after a replaced image show the plain one.
  const stand = cached?.url && cached.sourceUrl === entry.url ? cached.url : '';
  const job = originalFeatherQueue.then(() => renderFeatherPreview(cacheKey, id, entry, rect, feather));
  originalFeatherQueue = job;
  featherCache.set(cacheKey, { id, url: stand, job });
  originalFeatherJobs.push(job);
  return stand || entry.url;
}

async function renderFeatherPreview(cacheKey, id, entry, rect, feather) {
  const session = runtime.session;
  const stale = () => featherCache.get(cacheKey)?.id !== id || session !== runtime.session;
  await new Promise(resolve => setTimeout(resolve, 0));
  if (stale()) return true;
  let canvas;
  try {
    canvas = featheredCanvas(entry.image, rect.width, rect.height, feather);
    const blob = await canvasToBlob(canvas);
    if (stale()) return true;
    const previous = featherCache.get(cacheKey);
    if (previous.url) URL.revokeObjectURL(previous.url);
    featherCache.set(cacheKey, { id, url: URL.createObjectURL(blob), sourceUrl: entry.url });
    applyFeatherPreview(cacheKey);
    return true;
  } catch (error) {
    if (!stale()) featherCache.set(cacheKey, { url: featherCache.get(cacheKey).url, sourceUrl: entry.url });
    console.warn('地图羽化生成失败', error);
    return false;
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
  }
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
  if (img && originalDisplay) img.src = url;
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
  $('memoryCard').classList.toggle('is-warning', mem > memoryLimitMb);
  $('memoryCard').title = mem > memoryLimitMb ? `已超过内存保护上限 ${memoryLimitMb} MB，自动扩图会暂停` : `内存保护上限 ${memoryLimitMb} MB`;
}

/** Status pill at the bottom: how many tiles are generating, with a cancel button. */
function updateTaskInfo() {
  const total = runtime.busy.size;
  const bar = $('genStatus');
  bar.classList.toggle('hidden', !total && !runtime.auto.running);
  const expanding = runtime.auto.kind === 'expand';
  const draining = expanding && runtime.auto.stop;
  $('genStatusText').textContent = draining ? '正在接收本轮结果…' : total ? `正在生成 ${total} 块` : '自动扩图中';
  $('autoLabel').textContent = draining ? '等待本轮完成' : expanding ? '停止自动扩图' : '自动扩图';
  $('autoBtn').disabled = !state.source || draining || (runtime.auto.running && !expanding);
  $('genStopBtn').textContent = expanding ? '停止自动扩图' : '取消生成';
  $('genStopBtn').disabled = draining;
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
  if (!wheelFrame) wheelFrame = requestAnimationFrame(() => {
    wheelFrame = 0;
    applyTransform();
  });
}

// ---------------------------------------------------------------- source/tile management
function validateImageFile(file, maxBytes = MAX_SOURCE_BYTES) {
  if (!file) return '请选择图片文件';
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return '仅支持 PNG、JPG、WebP 图片';
  if (file.size > maxBytes) return `图片不能超过 ${maxBytes / 1024 / 1024}MB`;
  return '';
}

async function decodeChecked(blob, name, expected = null) {
  const entry = await loadImage(blob, name);
  if (expected && (entry.width !== expected.width || entry.height !== expected.height)) {
    releaseImage(entry);
    throw new Error(`图片尺寸为 ${entry.width}×${entry.height}，需要 ${expected.width}×${expected.height}`);
  }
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
    source: null, perspective: null, tiles: {}, tileImages: {}, layerImages: {}, feathers: {}, stackOrder: [], activeLayer: 'overall', selectedKey: CENTER_KEY,
    pan: { x: 0, y: 0 }, zoom: 1, hiddenTiles: {},
  });
}

async function setSource(blob, name, { perspective = null, expected = null } = {}) {
  const entry = await decodeChecked(blob, name, expected);
  if (!mapImageFormat(entry.width, entry.height)) {
    releaseImage(entry);
    throw new Error(`主图尺寸 ${entry.width}×${entry.height} 不符合 Banana3 的 4K 或 8K 画幅，请查看使用说明中的尺寸表`);
  }
  resetState();
  state.source = entry;
  state.perspective = perspective;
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
  const problem = validateImageFile(file, 160 * 1024 * 1024);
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
  if (memoryMb() > memoryLimitMb) { toast('已占用较多内存，请先保存项目并清空部分图块', 'error'); return false; }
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
    signal: args.signal || runtime.controller.signal,
    onStatus: status => { runtime.taskStatus.set(id, STATUS_TEXT[status] || status); render(); },
  });
}

/** Neighbour overlap layers of a tile and its pixel size: what the template (and the expansion layout) is drawn on. */
function templateFrame(key, tile) {
  const info = stageInfo();
  const rect = tileRect(tile, info);
  return { layers: templateLayers(tile, key, allTiles(), hasOverall, info, stackKeys()), width: rect.width, height: rect.height };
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
 * `custom` comes from the "AI生成" dialog: { extra, artStyle, layout, styleKeys }.
 * Without it (auto expand) the page-wide prompt is used.
 */
async function generateTile(key, { silent = false, custom = null, prepared = false, signal: roundSignal = null } = {}) {
  const tile = tileOf(key);
  const id = `overall:${key}`;
  // `prepared`: the caller (a batch) already marked this tile busy and repainted once for the whole batch.
  if (!tile || key === CENTER_KEY || !state.source) {
    if (prepared) { setBusy(id, false); render(); }
    return null;
  }
  if (!prepared && runtime.busy.has(id)) return null;
  const source = state.source;
  const signal = roundSignal || runtime.controller.signal;
  if (!prepared) {
    setBusy(id, true, '准备中');
    render();
  }
  let generated = null;
  const references = [];
  try {
    const format = requireSourceFormat();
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
    generated = await trackedGenerate(id, { prompt, references, ratio: format.ratio, resolution: format.resolution, signal });
    const entry = await fetchResult(generated, blob => decodeChecked(blob, `tile_${safeName(key)}.png`, format), signal);
    // The tile may have been deleted or the project replaced while waiting.
    if (state.source !== source || state.tiles[key] !== tile) { releaseImage(entry); return null; }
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

/** Base prompt shown read-only in the tile dialog: the page-wide expansion prompt with the perspective. */
const tileBasePrompt = (perspective = state.perspective) => perspective ? expandPrompt(perspective, '', prompts.expand) : prompts.expand;

async function requestLayerImages(key, base, plan, signal, onStatus) {
  let generated;
  const references = [];
  const entries = [];
  try {
    const format = requireSourceFormat();
    references.push(await uploadReference(await shrinkReference(base.blob), `layers_ref_${safeName(key)}.png`));
    generated = await generateImage({
      model: currentModel(), prompt: layerGenerationPrompt(plan), references,
      ratio: format.ratio, resolution: format.resolution, signal, onStatus,
    });
    const count = generated.images.length;
    if (count !== plan.length) throw new Error(`需要 ${plan.length} 张分层图片，模型返回了 ${count} 张，请重新生成`);
    await fetchResults(generated, async (blob, index) => {
      const entry = await decodeChecked(blob, `${plan[index].layer}_${safeName(key)}.png`, format);
      entries.push(entry);
      return entry;
    }, signal);
    if (signal.aborted) throw new GenerationAborted();
    return entries;
  } catch (error) {
    entries.forEach(releaseImage);
    throw error;
  } finally {
    releaseReferences(references);
    releaseResult(generated);
  }
}

/** Batch production writes the returned layers to their planned destinations. */
async function generateLayers(key, plan) {
  const base = overallFor(key);
  if (!base || isBusy(key)) return;
  const id = `layers:${key}`;
  setBusy(id, true, '准备中');
  render();
  let entries = [];
  try {
    entries = await requestLayerImages(key, base, plan, runtime.controller.signal, status => {
      runtime.taskStatus.set(id, STATUS_TEXT[status] || status);
      render();
    });
    if (overallFor(key) !== base) return;
    plan.forEach((item, index) => setLayerImage(item.layer, key, entries[index]));
    entries = [];
    markDirty();
  } finally {
    entries.forEach(releaseImage);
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
  if (runtime.auto.kind === 'expand') { stopAutoExpand(); return; }
  if (runtime.auto.running) return;
  if (!state.source) { openGenerate(); return; }
  $('autoPerspectiveField').classList.toggle('hidden', Boolean(state.perspective));
  $('autoPerspective').value = '';
  $('autoDialog').showModal();
}

/**
 * Resolve after the browser has painted what was changed so far. The first tile templates are drawn
 * on 8K canvases in one long main-thread task; without this the "自动扩图中" pill and the closed
 * dialog only show up after that task. `requestAnimationFrame` never fires in a background tab, so
 * the timer is the fallback.
 */
const nextPaint = () => new Promise(resolve => {
  const done = () => { clearTimeout(timer); resolve(); };
  const timer = setTimeout(done, 100);
  requestAnimationFrame(() => setTimeout(done, 0));
});

async function autoExpand() {
  if (!state.source || runtime.auto.running) return;
  const target = readCount('autoCount', 4, 1, 100);
  const limit = concurrency();
  const source = state.source;
  const run = { kind: 'expand', running: true, stop: false };
  runtime.auto = run;
  $('autoProgress').classList.remove('hidden');
  updateTaskInfo();
  await nextPaint();   // show the running state before the heavy template drawing starts
  const attempted = new Set();
  let done = 0;
  let failed = 0;
  try {
    while (attempted.size < target && !run.stop && state.source === source) {
      // Make the candidates from newly completed tiles available before each ranking.
      let added = 0;
      for (const key of [CENTER_KEY, ...Object.keys(state.tileImages)]) added += expandFrom(key);
      if (added) markDirty();
      const keys = rankExpansionTiles(allTiles(), hasOverall, key => !attempted.has(key) && !isBusy(key));
      const batch = keys.slice(0, Math.min(limit, target - attempted.size));
      if (!batch.length) { if (added) render(); break; }
      batch.forEach(key => attempted.add(key));
      let finished = 0;
      const runTile = async key => {
        try {
          if (await generateTile(key, { silent: true, prepared: true, signal: roundSignal })) done++;
        } catch (error) {
          if (error instanceof GenerationAborted || error?.name === 'AbortError') return;
          failed++;
          handleGenerationError(error);
          if (error?.code === 'storage_quota_exceeded' || error?.status === 403 || error?.status === 413) run.stop = true;
        } finally {
          finished++;
          const settled = attempted.size - batch.length + finished;
          $('autoProgressBar').style.width = `${Math.round(settled / target * 100)}%`;
        }
      };
      // Mark the whole round busy and repaint once. Each tile then draws its 8K template in its own
      // main-thread task, so the page can paint and react in between instead of freezing for the sum.
      // A round that was started still finishes after "停止"; only a hard cancel or a replaced project
      // skips the tiles that have not started yet.
      const roundSignal = runtime.controller.signal;
      batch.forEach(key => setBusy(`overall:${key}`, true, '准备中'));
      render();
      const running = [];
      for (const [index, key] of batch.entries()) {
        await nextPaint();   // also before the first tile, so "准备中" is painted before its 8K template is drawn
        if (roundSignal.aborted || state.source !== source) {
          batch.slice(index).forEach(skipped => setBusy(`overall:${skipped}`, false));
          render();
          break;
        }
        running.push(runTile(key));
      }
      await Promise.all(running);
      if (failed && !done) break;
    }
    if (state.source === source) {
      toast(`${run.stop ? '自动扩图已停止' : '自动扩图结束'}：完成 ${done} 张，失败 ${failed} 张`, failed ? 'error' : 'success');
    }
  } finally {
    runtime.auto = { running: false, stop: false };
    $('autoProgress').classList.add('hidden');
    $('autoProgressBar').style.width = '0%';
    updateTaskInfo();
    render();
  }
}

function stopAutoExpand() {
  if (runtime.auto.kind !== 'expand' || runtime.auto.stop) return;
  runtime.auto.stop = true;
  updateTaskInfo();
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
  for (const [key, tile] of stackedTiles(layer)) {
    const entry = imageFor(key, layer);
    const left = Math.round((tile.x - bounds.minX) * bounds.unitW);
    const top = Math.round((tile.y - bounds.minY) * bounds.unitH);
    const w = Math.max(1, Math.round(tile.w * bounds.unitW));
    const h = Math.max(1, Math.round(tile.h * bounds.unitH));
    const feather = featherFor(key);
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
      for (const [key, tile] of stackedTiles(layer)) {
        const entry = imageFor(key, layer);
        const w = Math.max(1, Math.round(tile.w * common.unitW));
        const h = Math.max(1, Math.round(tile.h * common.unitH));
        const feather = featherFor(key);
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
      for (const [key, tile] of stackedTiles(layer)) {
        const entry = imageFor(key, layer);
        const w = Math.max(1, Math.round(tile.w * bounds.unitW));
        const h = Math.max(1, Math.round(tile.h * bounds.unitH));
        const feather = layer !== 'overall' ? normalizeFeather() : featherFor(key);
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
/** The view/settings fields in the shape project.js stores them. */
function cacheSettingsSource() {
  return {
    feathers: state.feathers,
    stackOrder: stackKeys(),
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
    stackOrder: stackKeys(),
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
      source, tiles: data.tiles, tileImages, layerImages, feathers: data.feathers, stackOrder: data.stackOrder,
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
  const session = runtime.session;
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

// ---------------------------------------------------------------- controls
function syncControls() {
  $('hOverlap').value = state.hOverlap;
  $('vOverlap').value = state.vOverlap;
  $('hOverlapValue').textContent = `${state.hOverlap}%`;
  $('vOverlapValue').textContent = `${state.vOverlap}%`;
  paintRange($('hOverlap'));
  paintRange($('vOverlap'));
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
  resolution: DEFAULT_RESOLUTION,
  perspective: 'topdown',
  layout: null,          // structured layout { strokes, labels, elements }; stays editable
  result: null,          // { blob, url } once a map has been generated
  controller: null,
  busy: false,
};

function renderSegments() {
  $('perspectiveSeg').innerHTML = PERSPECTIVES.map(item =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-perspective" data-ms-value="${item.value}" aria-pressed="${generateState.perspective === item.value}" aria-checked="${generateState.perspective === item.value}">${item.label}</button>`).join('');
  $('ratioSeg').innerHTML = ASPECT_RATIOS.map(item =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-ratio" data-ms-value="${item.value}" aria-pressed="${generateState.ratio === item.value}" aria-checked="${generateState.ratio === item.value}">${item.label}</button>`).join('');
  $('resolutionSeg').innerHTML = Object.keys(MAP_IMAGE_FORMATS).map(value =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-resolution" data-ms-value="${value}" aria-pressed="${generateState.resolution === value}" aria-checked="${generateState.resolution === value}">${value.toUpperCase()}</button>`).join('');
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
  const { ratio, resolution, perspective } = generateState;
  const [expectedWidth, expectedHeight] = MAP_IMAGE_FORMATS[resolution][ratio];
  const expected = { width: expectedWidth, height: expectedHeight };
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
    const prompt = basePrompt({ perspective, details, layoutText: hasLayout ? layoutPrompt(generateState.layout, width, height) : '' });
    generated = await generateImage({
      model: currentModel(), prompt, references, ratio, resolution, signal: controller.signal,
      onStatus: status => { $('generateStatus').textContent = `${STATUS_TEXT[status] || status}…`; },
    });
    // The preview needs the bytes in the browser; the server copy is released once they are decoded.
    const blob = await fetchResult(generated, async downloaded => { await decodeChecked(downloaded, 'preview.png', expected).then(releaseImage); return downloaded; }, controller.signal);
    generateState.result = { blob, url: URL.createObjectURL(blob), perspective, expected };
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
    const { blob, perspective, expected } = generateState.result;
    await setSource(blob, `generated_${Date.now()}.png`, { perspective, expected });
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
// The original page's "AI生成": the tile's own request, layout, art style and style
// references, then the task is submitted. The ratio and resolution follow the source map.
const LAST_EXTRA_KEY = 'mediaforge.mapStitch.lastExtraPrompt';
const tileDialog = { key: '', session: -1, perspective: null, layout: null, styleOpen: false, styleKeys: [] };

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
  if (isBusy(key)) { toast('该图块正在生成图片', 'info'); return; }
  Object.assign(tileDialog, { key, session: runtime.session, perspective: state.perspective, layout: null, styleOpen: false, styleKeys: [] });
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
  const format = sourceFormat();
  const perspective = state.perspective || tileDialog.perspective;
  $('tileBasePrompt').value = tileBasePrompt(perspective);
  $('tileRatio').textContent = format?.ratio || '不支持的尺寸';
  $('tileResolution').textContent = format ? `${format.resolution.toUpperCase()} · ${format.width}×${format.height}` : '不支持的尺寸';
  $('tilePerspectiveHint').textContent = state.perspective ? '与主图视角一致' : '为上传的主图选择扩图视角';
  $('tilePerspectiveSeg').innerHTML = PERSPECTIVES.map(item =>
    `<button type="button" class="ms-seg-btn" role="radio" data-ms-action="pick-tile-perspective" data-ms-value="${item.value}" aria-pressed="${perspective === item.value}" aria-checked="${perspective === item.value}" ${state.perspective ? 'disabled' : ''}>${item.label}</button>`).join('');
  $('tileRunBtn').disabled = !format || !perspective;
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
  if (!guardGeneration() || !sourceFormat() || !confirmExpansionPerspective(tileDialog.perspective)) return;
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

function updateMemoryLimit() {
  const input = $('memoryLimitInput');
  const limit = input.valueAsNumber;
  if (!Number.isInteger(limit) || limit < MIN_MEMORY_LIMIT_MB || limit > MAX_MEMORY_LIMIT_MB) {
    input.value = memoryLimitMb;
    toast(`内存限制需为 ${MIN_MEMORY_LIMIT_MB}–${MAX_MEMORY_LIMIT_MB} MB 之间的整数`, 'error');
    return;
  }
  memoryLimitMb = limit;
  saveMemoryLimit(limit);
  updateStats();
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
  toast('提示词已保存', 'success');
}

// ---------------------------------------------------------------- custom layering
const layering = { key: '', session: -1, preset: 'default', rows: Array(CUSTOM_LAYER_COUNT).fill(''), base: null, results: [], running: false, controller: null };

function openLayering(key) {
  if (!overallFor(key)) return;
  if (layering.running || isBusy(key)) { toast('请等待当前图块处理结束', 'info'); return; }
  discardLayeringResults();
  Object.assign(layering, { key, session: runtime.session, base: overallFor(key), results: [] });
  $('layeringStatus').textContent = '';
  syncLayering();
  $('layeringDialog').showModal();
}

const layeringLabel = key => (key === CENTER_KEY ? '主图' : labelForTile(tileOf(key)) || key);

function syncLayering() {
  const picking = !layering.results.length;
  $('layeringTitle').textContent = `分层生产 · ${layeringLabel(layering.key)}`;
  $('layeringPick').classList.toggle('hidden', !picking);
  $('layeringResults').classList.toggle('hidden', picking);
  $('layeringStartBtn').classList.toggle('hidden', !picking);
  $('layeringApplyBtn').classList.toggle('hidden', picking);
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
    $('layeringStartBtn').querySelector('span').textContent = layering.running ? '生成中…' : '分层生成';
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

async function runLayering() {
  const plan = currentLayeringPlan();
  if (!plan.length || layering.running || !guardGeneration()) return;
  const { key, base } = layering;
  if (layering.session !== runtime.session || overallFor(key) !== base) {
    $('layeringDialog').close();
    toast('地图已更新，请重新打开分层生产', 'info');
    return;
  }
  const controller = new AbortController();
  Object.assign(layering, { running: true, controller });
  runtime.layering.add(key);
  render();
  syncLayering();
  $('layeringStatus').textContent = `正在准备 ${plan.length} 个图层…`;
  let entries = [];
  try {
    entries = await requestLayerImages(key, base, plan, controller.signal, status => {
      $('layeringStatus').textContent = `${STATUS_TEXT[status] || status} · ${plan.length} 个图层`;
    });
    if (controller.signal.aborted) return;
    if (layering.session !== runtime.session || overallFor(key) !== base) throw new Error('地图已更新，请重新打开分层生产');
    layering.results = plan.map((item, index) => ({ label: item.label, entry: entries[index], destination: item.layer }));
    entries = [];
    $('layeringStatus').textContent = '为每张结果选择写入的图层，或跳过。';
  } catch (error) {
    if (!(error instanceof GenerationAborted || error?.name === 'AbortError')) {
      $('layeringStatus').textContent = `分层失败：${errorText(error)}`;
      handleGenerationError(error);
    }
  } finally {
    entries.forEach(releaseImage);
    layering.running = false;
    layering.controller = null;
    runtime.layering.delete(key);
    render();
    if ($('layeringDialog').open) syncLayering();
    sweepServerCopies();
  }
}

function applyLayering() {
  if (layering.session !== runtime.session || overallFor(layering.key) !== layering.base) { $('layeringDialog').close(); toast('地图已更新，分层结果已丢弃', 'info'); return; }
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

function selectAutoFeather(value) {
  for (const button of $('autoFeatherValue').querySelectorAll('[data-ms-value]')) {
    button.setAttribute('aria-pressed', String(button.dataset.msValue === value));
  }
}

async function renderFeatherChange(next) {
  if (featherBeforeRender) return false;
  const progress = $('featherProgress');
  featherBeforeRender = state.feathers;
  clearTimeout(previewTimer);
  progress.showModal();
  // Give the loading indicator a frame before starting the pixel work.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  state.feathers = next;
  let completed = false;
  try {
    await render(true);
    completed = true;
    markSettingsDirty();
  } catch (error) {
    state.feathers = featherBeforeRender;
    toast(errorText(error), 'error');
  } finally {
    featherBeforeRender = undefined;
    render();
    progress.close();
  }
  return completed;
}

async function applyAutoFeather() {
  const value = Number($('autoFeatherValue').querySelector('[aria-pressed="true"]')?.dataset.msValue);
  if (!state.source || ![0, 5].includes(value)) return;
  const order = stackKeys();
  const tiles = allTiles();
  const next = {};
  const hasVisibleBackdrop = key => hasOverall(key) && !state.hiddenTiles[key];
  for (const key of order) {
    if (!hasOverall(key)) continue;
    const sides = featherSidesWithBackdrop(order, tiles, hasVisibleBackdrop, key);
    next[key] = {
      top: sides.top ? value : 0,
      right: sides.right ? value : 0,
      bottom: sides.bottom ? value : 0,
      left: sides.left ? value : 0,
    };
  }
  $('autoFeatherDialog').close();
  if (await renderFeatherChange(next)) toast(`已应用 ${value}% 自动羽化`, 'success');
}

async function handleAction(action, target) {
  const key = target.dataset.msKey || state.selectedKey;
  // "tile-layer:surface" style actions carry their argument after the colon.
  const [name, arg] = action.split(':');
  switch (name) {
    case 'pick-source': $('sourceInput').click(); break;
    case 'download-source': {
      const source = state.source;
      if (source) downloadBlob(source.blob, source.name);
      break;
    }
    case 'pick-project': $('projectInput').click(); break;
    case 'save-project': await saveProject(); break;
    case 'close-auto': $('autoDialog').close(); break;
    case 'run-auto':
      if (!sourceFormat()) { toast('主图尺寸不符合 Banana3 的 4K 或 8K 画幅，请重新导入主图', 'error'); break; }
      if (!guardGeneration() || !confirmExpansionPerspective($('autoPerspective').value)) break;
      $('autoDialog').close(); await autoExpand(); break;
    case 'open-auto-feather':
      selectAutoFeather('5');
      $('autoFeatherDialog').showModal();
      break;
    case 'select-auto-feather': selectAutoFeather(target.dataset.msValue); break;
    case 'apply-auto-feather': await applyAutoFeather(); break;
    case 'auto-expand': toggleAutoExpand(); break;
    case 'open-cache': refreshCacheInfo(); $('cacheDialog').showModal(); break;
    case 'close-cache': $('cacheDialog').close(); break;
    case 'open-help':
      $('sourceFormats').textContent = Object.entries(MAP_IMAGE_FORMATS).map(([resolution, ratios]) =>
        `${resolution.toUpperCase()}：${Object.entries(ratios).map(([ratio, pixels]) => `${ratio} ${pixels.join('×')}`).join('、')}`).join('。');
      $('helpDialog').showModal();
      break;
    case 'close-help': $('helpDialog').close(); break;
    case 'reset-project': {
      if (await confirmDialog({ title: '清空画布？', message: '当前图片、图块和本地自动缓存将被清除。可先保存状态。', confirmText: '清空', tone: 'danger' }) !== 'confirm') break;
      $('cacheDialog').close();
      stopGeneration();
      clearTimeout(runtime.saveTimer);
      resetState();
      runtime.dirty = false;
      setLeaveGuard(false);
      render();
      await cache.clear().catch(error => toast(errorText(error), 'error'));
      refreshCacheInfo();
      break;
    }
    case 'clear-cache': {
      if (await confirmDialog({ title: '清除本地缓存？', message: '只清除浏览器里的自动缓存，不影响当前页面中的项目。清除后刷新页面将无法自动恢复。', confirmText: '清除', tone: 'danger' }) !== 'confirm') break;
      await cache.clear().catch(error => toast(errorText(error), 'error'));
      refreshCacheInfo(); toast('本地缓存已清除，当前页面数据仍保留', 'success'); break;
    }
    case 'open-generate': openGenerate(); break;
    case 'close-generate': closeGenerate(); break;
    case 'pick-perspective':
      generateState.perspective = target.dataset.msValue;
      if (!state.source) $('perspectiveSelect').value = generateState.perspective;
      renderSegments();
      break;
    case 'pick-ratio': generateState.ratio = target.dataset.msValue; syncGenerateForm(); break;
    case 'pick-resolution': generateState.resolution = target.dataset.msValue; syncGenerateForm(); break;
    case 'open-layout': openLayoutEditor(); break;
    case 'clear-layout': generateState.layout = null; syncGenerateForm(); break;
    case 'redo-generate': discardGenerated(); $('generateStatus').textContent = ''; syncGenerateForm(); break;
    case 'run-base-generate': await runBaseGenerate(); break;
    case 'use-base-generate': await useBaseGenerate(); break;
    case 'fit': fitView(); break;
    case 'toggle-borders': state.hideBorders = !state.hideBorders; updateBorderControls(); markSettingsDirty(); break;
    case 'toggle-levels': state.showLevels = !state.showLevels; render(); break;
    case 'toggle-cards': state.hideCards = !state.hideCards; render(); break;
    case 'tile-stack-up': moveTile(key, 'up'); break;
    case 'tile-stack-down': moveTile(key, 'down'); break;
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
    case 'pick-tile-perspective': if (!state.perspective) { tileDialog.perspective = target.dataset.msValue; syncTileDialog(); } break;
    case 'tile-layer-download': {
      const item = imageFor(key, state.activeLayer);
      if (item) {
        const name = state.activeLayer === 'overall' ? item.name : `${projectName()}_${safeName(key)}_${state.activeLayer}.png`;
        downloadBlob(item.blob, name);
      }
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
    case 'start-layering': await runLayering(); break;
    case 'apply-layering': applyLayering(); break;
    case 'tile-upload': pendingUpload = { key, layer: state.activeLayer }; $('tileInput').click(); break;
    case 'tile-remove': {
      if (await confirmDialog({ title: '卸载图块图片？', message: '该图块的图片及其分层、羽化设置将被清除，空框保留。', confirmText: '卸载', tone: 'danger' }) !== 'confirm') break;
      releaseImage(state.tileImages[key]); delete state.tileImages[key]; delete state.feathers[key];
      DERIVED_LAYERS.forEach(layer => removeLayerImage(layer, key));
      forgetFeather(key); render(); markDirty(); break;
    }
    case 'tile-delete': removeEmptyTile(key); render(); markDirty(); break;
    case 'stop': if (runtime.auto.kind === 'expand') stopAutoExpand(); else stopGeneration(); break;
    case 'generate-layer-all': {
      if (runtime.auto.running || !guardGeneration()) break;
      const plan = layerGenerationPlan(prompts.layers);
      // A tile is done when every planned layer exists; tiles missing any of them are regenerated in full.
      const keys = Object.keys(allTiles()).filter(k => hasOverall(k) && plan.some(item => !imageFor(k, item.layer)));
      if (!keys.length) { toast('所有图块都已有分层', 'info'); break; }
      if (await confirmDialog({ title: '批量分层生成？', message: `将为 ${keys.length} 个图块各发 1 次请求，一次生成${plan.map(item => item.label).join('、')}，共 ${keys.length} 次计费。已有的分层图片会被替换。`, confirmText: '开始' }) !== 'confirm') break;
      if (runtime.auto.running) break;
      runtime.auto = { kind: 'layers', running: true, stop: false }; updateTaskInfo();
      let failed = 0;
      try {
        await runWithLimit(keys, concurrency(), async k => {
          try { await generateLayers(k, plan); } catch (error) { failed++; handleGenerationError(error); }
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
  // Raising a feather needs something under that side; lowering is always allowed.
  if (delta > 0 && !featherSides(key)[side]) { toast('这一边下方没有可露出的图片，羽化不会有效果', 'info'); return; }
  const next = normalizeFeather(state.feathers[key]);
  next[side] = clamp(next[side] + delta, 0, MAX_FEATHER);
  void renderFeatherChange({ ...state.feathers, [key]: next });
}
$('featherProgress').addEventListener('cancel', event => event.preventDefault());
stageEl.addEventListener('click', event => {
  const button = event.target.closest('[data-ms-feather]');
  if (button) { event.stopPropagation(); nudgeFeather(button.dataset.msKey, button.dataset.msFeather, FEATHER_STEP); }
});
stageEl.addEventListener('contextmenu', event => {
  const button = event.target.closest('[data-ms-feather]');
  if (button) { event.preventDefault(); event.stopPropagation(); nudgeFeather(button.dataset.msKey, button.dataset.msFeather, -FEATHER_STEP); }
});

/**
 * The tile under a screen point. A label or card belongs to the tile of its slot, wherever that tile
 * sits in the stack; otherwise it is the top-most tile frame under the point.
 */
function tileKeyAt(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    const slot = el.closest?.('[data-ms-slot]');
    if (slot) return slot.dataset.msSlot;
    if (el.dataset?.msTile) return el.dataset.msTile;
  }
  return '';
}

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
    const key = tileKeyAt(event.clientX, event.clientY);
    if (key) setSelected(key);
    else if (state.selectedKey) { state.selectedKey = ''; render(); }
  } else markSettingsDirty();
});
viewportEl.addEventListener('contextmenu', event => event.preventDefault());
$('displayQualityBtn').addEventListener('click', () => {
  originalDisplay = !originalDisplay;
  localStorage.setItem('map-stitch-display-quality', originalDisplay ? 'original' : 'preview');
  render();
});
viewportEl.addEventListener('wheel', event => {
  event.preventDefault();
  const box = viewportEl.getBoundingClientRect();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.height : 1;
  zoomAt(Math.exp(-event.deltaY * unit * 0.0015), event.clientX - box.left, event.clientY - box.top);
}, { passive: false });
window.addEventListener('resize', () => { if (state.source) applyTransform(); });

$('sourceInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; importSource(file); });
$('projectInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; loadProject(file); });
$('tileInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; if (pendingUpload) uploadTileImage(pendingUpload.key, file, pendingUpload.layer); });
viewportEl.addEventListener('dragover', event => event.preventDefault());
viewportEl.addEventListener('drop', event => {
  event.preventDefault();
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  const key = tileKeyAt(event.clientX, event.clientY);
  if (state.source && key && (state.activeLayer !== 'overall' || key !== CENTER_KEY)) uploadTileImage(key, file, state.activeLayer);
  else importSource(file);
});

$('modelSelect').addEventListener('change', event => { runtime.modelId = event.target.value; });
$('perspectiveSelect').addEventListener('change', event => { if (!state.source && event.target.value) generateState.perspective = event.target.value; });
$('memoryLimitInput').value = memoryLimitMb;
$('memoryLimitInput').addEventListener('change', updateMemoryLimit);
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
