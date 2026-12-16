// Layout planner UI. The drawing surface is an SVG whose viewBox is the chosen map size, so a
// layout drawn for 16:9 stays correct on any screen. The editor edits a structured layout
// (see layout-model.js) and hands it back on apply; re-opening it keeps every stroke editable.

import {
  DEFAULT_BRUSH_PERCENT, DEFAULT_ELEMENT_SIZE, LAYOUT_COLORS, LAYOUT_MODES, MAX_BRUSH_PERCENT, MAX_ELEMENTS, MAX_ELEMENT_SIZE, MAX_LABEL_LENGTH,
  MIN_BRUSH_PERCENT, MIN_ELEMENT_SIZE, POLYGON_CLOSE_RADIUS_PX, colorById, drawLayout, elementRect, isUsableStroke, meaningOf, shapePath, strokePixels,
} from './layout-model.js';
import { paintRange } from './range.js';

const clamp01 = value => Math.min(1, Math.max(0, value));
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function loadElementImage(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { reject(new Error('仅支持 PNG、JPG、WebP 图片')); return; }
    if (file.size > 20 * 1024 * 1024) { reject(new Error('图片元素不能超过 20 MB')); return; }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => resolve({ image, url });
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取图片')); };
    image.src = url;
  });
}

/**
 * dom: { dialog, title, modeSelect, hint, uploadBtn, uploadInput, error, colors, meaning, meaningLabel, widthWrap, widthInput,
 *        widthValue, sizeWrap, sizeInput, sizeValue, elementSelect, removeBtn, undoBtn, clearBtn, polygonDone, polygonCancel,
 *        applyBtn, svg, note }
 */
export function createLayoutEditor(dom) {
  const model = { strokes: [], labels: {}, elements: [] };
  let width = 1600;
  let height = 900;
  let mode = 'brush';
  let colorId = LAYOUT_COLORS[0].id;
  let widthPercent = DEFAULT_BRUSH_PERCENT;
  let draft = null;        // stroke being drawn (or the open polygon)
  let brushPointer = null;
  let hover = null;        // pointer position while a polygon is open
  let active = null;       // pointer-driven gesture: { pointerId, stroke }
  let moving = null;       // element drag: { pointerId, element, offset }
  let dragPreview = null;  // element at its dragged position, not yet committed
  let selectedId = '';
  let loading = false;
  let onApply = () => {};
  let onCancel = () => {};
  // Neighbour images drawn over the layout when planning an expansion tile: the seams cover the
  // overlapping marks, exactly as in the template sent to the model. Empty for the first map.
  let overlays = [];

  const polygon = () => (draft && draft.mode === 'polygon' ? draft : null);
  const busy = () => Boolean(draft || dragPreview || loading);
  const polygonClosable = () => Boolean(polygon() && shapePath('polygon', polygon().points));
  const selected = () => dragPreview || model.elements.find(item => item.id === selectedId) || null;

  // ------------------------------------------------------------ rendering
  function strokeNode(stroke, key) {
    const { color, lineWidth, points } = strokePixels(stroke, width, height);
    if (stroke.mode !== 'brush') {
      const d = shapePath(stroke.mode, points);
      if (d) return `<path d="${d}" fill="${color}" fill-rule="evenodd" data-key="${key}"></path>`;
    }
    if (points.length === 1) return `<circle cx="${points[0].x}" cy="${points[0].y}" r="${stroke.mode === 'brush' ? lineWidth / 2 : 3}" fill="${color}"></circle>`;
    const line = points.map(p => `${p.x},${p.y}`).join(' ');
    return `<polyline points="${line}" fill="none" stroke="${color}" stroke-width="${stroke.mode === 'brush' ? lineWidth : 2}" stroke-linecap="round" stroke-linejoin="round"></polyline>`;
  }

  function updateBrushCursor() {
    const cursor = dom.svg.querySelector('.ms-brush-cursor');
    if (!cursor) return;
    cursor.style.display = brushPointer ? '' : 'none';
    if (!brushPointer) return;
    const { color, lineWidth } = strokePixels(active?.stroke || { colorId, widthPercent, points: [] }, width, height);
    cursor.setAttribute('cx', brushPointer.x * width);
    cursor.setAttribute('cy', brushPointer.y * height);
    cursor.setAttribute('r', lineWidth / 2);
    cursor.setAttribute('fill', color);
  }

  function drawSvg() {
    dom.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    // Size the canvas to the window so tall aspect ratios never push the dialog off screen.
    dom.svg.style.aspectRatio = `${width} / ${height}`;
    const parts = ['<rect width="100%" height="100%" fill="#faf7f0"></rect>'];
    model.strokes.forEach((stroke, index) => parts.push(strokeNode(stroke, index)));
    if (draft) {
      const preview = polygon() && hover ? { ...draft, points: [...draft.points, hover] } : draft;
      parts.push(`<g opacity="${polygon() ? 0.65 : 1}">${strokeNode(preview, 'draft')}`);
      if (polygon()) {
        const color = colorById(draft.colorId).color;
        draft.points.forEach((point, index) => parts.push(`<circle cx="${point.x * width}" cy="${point.y * height}" r="${index === 0 ? 5 : 3}" vector-effect="non-scaling-stroke" stroke="${color}" stroke-width="2" fill="white"></circle>`));
      }
      parts.push('</g>');
    }
    for (const element of model.elements) {
      const shown = dragPreview && dragPreview.id === element.id ? dragPreview : element;
      const rect = elementRect(shown, width, height);
      parts.push(`<image href="${shown.image.src}" x="${rect.x}" y="${rect.y}" width="${rect.width}" height="${rect.height}" preserveAspectRatio="none"></image>`);
    }
    for (const layer of overlays) {
      parts.push(`<image class="ms-layout-overlay" href="${escapeHtml(layer.url)}" x="${layer.offsetX}" y="${layer.offsetY}" width="${layer.drawWidth}" height="${layer.drawHeight}" preserveAspectRatio="none"></image>`);
    }
    const current = mode === 'element' ? selected() : null;
    if (current) {
      const rect = elementRect(current, width, height);
      parts.push(`<rect x="${rect.x}" y="${rect.y}" width="${rect.width}" height="${rect.height}" fill="none" stroke="#1677ff" stroke-width="2" stroke-dasharray="5 3" vector-effect="non-scaling-stroke"></rect>`);
    }
    if (mode === 'brush') parts.push('<circle class="ms-brush-cursor" aria-hidden="true"></circle>');
    dom.svg.innerHTML = parts.join('');
    dom.svg.classList.toggle('is-brush', mode === 'brush');
    updateBrushCursor();
    dom.svg.classList.toggle('is-elements', mode === 'element');
  }

  function renderControls() {
    const locked = busy();
    const modeInfo = LAYOUT_MODES.find(item => item.value === mode);
    dom.modeSelect.innerHTML = LAYOUT_MODES.map(item => `<button type="button" class="ms-seg-btn" data-mode="${item.value}" aria-pressed="${item.value === mode}" ${locked ? 'disabled' : ''}>${item.label}</button>`).join('');
    dom.hint.textContent = modeInfo.hint;
    const full = model.elements.length >= MAX_ELEMENTS;
    dom.uploadBtn.disabled = locked || full;
    dom.uploadBtn.title = full ? `最多摆放 ${MAX_ELEMENTS} 个图片元素` : '上传图片，支持透明背景';
    const elementMode = mode === 'element';
    dom.colorsWrap.classList.toggle('hidden', elementMode);
    dom.sizeWrap.classList.toggle('hidden', !elementMode);
    dom.widthWrap.classList.toggle('hidden', mode !== 'brush');
    dom.polygonTools.classList.toggle('hidden', mode !== 'polygon');
    dom.drawTools.classList.toggle('hidden', elementMode);
    if (!elementMode) {
      dom.colors.innerHTML = LAYOUT_COLORS.map(item => `<button type="button" class="ms-color-chip" data-color="${item.id}" aria-pressed="${item.id === colorId}" title="${item.name} · ${escapeHtml(meaningOf(model.labels, item.id))}" ${draft ? 'disabled' : ''}><span class="ms-swatch" style="background:${item.color}"></span><span class="ms-chip-name">${item.name} · </span>${escapeHtml(meaningOf(model.labels, item.id))}</button>`).join('');
      const current = colorById(colorId);
      dom.meaningLabel.textContent = `${current.name}代表的元素`;
      if (document.activeElement !== dom.meaning) dom.meaning.value = model.labels[colorId] ?? current.label;
      dom.widthInput.value = widthPercent;
      paintRange(dom.widthInput);
      dom.widthValue.textContent = `笔刷宽度 ${widthPercent}%`;
      dom.undoBtn.disabled = Boolean(draft && !polygon()) || (!model.strokes.length && !polygon());
      dom.clearBtn.disabled = Boolean(draft) || !model.strokes.length;
      dom.polygonDone.disabled = !polygonClosable();
      dom.polygonCancel.disabled = !polygon();
    } else {
      const current = selected();
      dom.elementSelect.innerHTML = model.elements.length
        ? model.elements.map(item => `<option value="${item.id}" ${item.id === selectedId ? 'selected' : ''}>${escapeHtml(item.name)}</option>`).join('')
        : '<option value="">上传图片元素后开始摆放</option>';
      dom.elementSelect.disabled = locked || !model.elements.length;
      dom.sizeWrap.classList.toggle('is-empty', !current);
      dom.sizeInput.disabled = locked || !current;
      dom.removeBtn.disabled = locked || !current;
      dom.sizeInput.value = current ? current.sizePercent : DEFAULT_ELEMENT_SIZE;
      paintRange(dom.sizeInput);
      dom.sizeValue.textContent = `元素大小 ${current ? current.sizePercent : DEFAULT_ELEMENT_SIZE}%`;
    }
    dom.applyBtn.disabled = locked;
  }

  const refresh = () => { drawSvg(); renderControls(); };

  // ------------------------------------------------------------ pointer handling
  const pointOf = event => {
    const box = dom.svg.getBoundingClientRect();
    return { x: clamp01((event.clientX - box.left) / box.width), y: clamp01((event.clientY - box.top) / box.height) };
  };

  function trackBrushPointer(event) {
    if (mode !== 'brush' || event.pointerType === 'touch') return;
    const box = dom.svg.getBoundingClientRect();
    brushPointer = event.clientX >= box.left && event.clientX <= box.right
      && event.clientY >= box.top && event.clientY <= box.bottom ? pointOf(event) : null;
    updateBrushCursor();
  }

  dom.svg.addEventListener('pointerenter', trackBrushPointer);

  function commit(stroke) {
    draft = null;
    hover = null;
    if (isUsableStroke(stroke)) model.strokes.push(stroke);
    refresh();
  }

  function cancelDraft() {
    draft = null;
    hover = null;
    active = null;
    refresh();
  }

  dom.svg.addEventListener('pointerdown', event => {
    if (event.button !== 0 || active || moving || loading) return;
    event.preventDefault();
    const point = pointOf(event);
    if (mode === 'element') {
      const px = point.x * width;
      const py = point.y * height;
      const hit = [...model.elements].reverse().find(item => {
        const rect = elementRect(item, width, height);
        return px >= rect.x && px <= rect.x + rect.width && py >= rect.y && py <= rect.y + rect.height;
      });
      selectedId = hit ? hit.id : '';
      if (hit) {
        const rect = elementRect(hit, width, height);
        moving = { pointerId: event.pointerId, element: hit, offset: { x: (rect.x + rect.width / 2) / width - point.x, y: (rect.y + rect.height / 2) / height - point.y } };
        dragPreview = hit;
        dom.svg.setPointerCapture(event.pointerId);
      }
      refresh();
      return;
    }
    const stroke = { mode, colorId, widthPercent, points: [point] };
    if (mode === 'polygon') {
      const open = polygon();
      if (!open) { draft = stroke; }
      else {
        const box = dom.svg.getBoundingClientRect();
        const distance = target => Math.hypot((point.x - target.x) * box.width, (point.y - target.y) * box.height);
        const first = open.points[0];
        const last = open.points[open.points.length - 1];
        if (polygonClosable() && distance(first) <= POLYGON_CLOSE_RADIUS_PX) { commit(open); return; }
        if (distance(last) > 2) draft = { ...open, points: [...open.points, point] };
      }
      hover = null;
      refresh();
      return;
    }
    dom.svg.setPointerCapture(event.pointerId);
    active = { pointerId: event.pointerId, stroke };
    draft = stroke;
    refresh();
  });

  dom.svg.addEventListener('pointermove', event => {
    trackBrushPointer(event);
    if (moving && moving.pointerId === event.pointerId) {
      const point = pointOf(event);
      dragPreview = { ...moving.element, center: { x: point.x + moving.offset.x, y: point.y + moving.offset.y } };
      drawSvg();
      return;
    }
    if (polygon()) { hover = pointOf(event); drawSvg(); return; }
    if (!active || active.pointerId !== event.pointerId) return;
    const point = pointOf(event);
    const last = active.stroke.points[active.stroke.points.length - 1];
    if (point.x === last.x && point.y === last.y) return;
    // Brush and free-area keep every point; the other shapes only need the start and the current end.
    const keepAll = active.stroke.mode === 'brush' || active.stroke.mode === 'free-area';
    active.stroke = { ...active.stroke, points: [...(keepAll ? active.stroke.points : [active.stroke.points[0]]), point] };
    draft = active.stroke;
    drawSvg();
  });

  dom.svg.addEventListener('pointerup', event => {
    if (moving && moving.pointerId === event.pointerId) {
      const moved = dragPreview;
      moving = null;
      dragPreview = null;
      if (moved) model.elements = model.elements.map(item => (item.id === moved.id ? moved : item));
      refresh();
      return;
    }
    if (!active || active.pointerId !== event.pointerId) return;
    const stroke = active.stroke;
    active = null;
    commit(stroke);
  });
  const abortGesture = event => {
    if (moving && moving.pointerId === event.pointerId) { moving = null; dragPreview = null; refresh(); return; }
    if (active && active.pointerId === event.pointerId) cancelDraft();
  };
  dom.svg.addEventListener('pointercancel', abortGesture);
  dom.svg.addEventListener('lostpointercapture', abortGesture);
  dom.svg.addEventListener('pointerleave', () => {
    brushPointer = null;
    updateBrushCursor();
    if (polygon()) { hover = null; drawSvg(); }
  });

  // ------------------------------------------------------------ controls
  dom.modeSelect.addEventListener('click', event => {
    const button = event.target.closest('[data-mode]');
    if (!button || busy()) return;
    mode = button.dataset.mode;
    brushPointer = null;
    if (mode === 'element' && !selectedId && model.elements.length) selectedId = model.elements[model.elements.length - 1].id;
    refresh();
  });
  dom.colors.addEventListener('click', event => {
    const button = event.target.closest('[data-color]');
    if (!button || draft) return;
    colorId = button.dataset.color;
    refresh();
  });
  dom.meaning.addEventListener('input', () => {
    model.labels[colorId] = dom.meaning.value.slice(0, MAX_LABEL_LENGTH);
    // Only the chip text changes; re-rendering everything would steal focus from the input.
    dom.colors.innerHTML = LAYOUT_COLORS.map(item => `<button type="button" class="ms-color-chip" data-color="${item.id}" aria-pressed="${item.id === colorId}" title="${item.name} · ${escapeHtml(meaningOf(model.labels, item.id))}"><span class="ms-swatch" style="background:${item.color}"></span><span class="ms-chip-name">${item.name} · </span>${escapeHtml(meaningOf(model.labels, item.id))}</button>`).join('');
  });
  dom.widthInput.addEventListener('input', () => {
    widthPercent = Math.min(MAX_BRUSH_PERCENT, Math.max(MIN_BRUSH_PERCENT, Number(dom.widthInput.value) || DEFAULT_BRUSH_PERCENT));
    updateBrushCursor();
    dom.widthValue.textContent = `笔刷宽度 ${widthPercent}%`;
  });
  dom.undoBtn.addEventListener('click', () => {
    const open = polygon();
    if (open) {
      if (open.points.length === 1) cancelDraft();
      else { draft = { ...open, points: open.points.slice(0, -1) }; hover = null; refresh(); }
      return;
    }
    model.strokes.pop();
    refresh();
  });
  dom.clearBtn.addEventListener('click', () => { if (!draft) { model.strokes = []; refresh(); } });
  dom.polygonDone.addEventListener('click', () => { if (polygonClosable()) commit(polygon()); });
  dom.polygonCancel.addEventListener('click', cancelDraft);

  dom.uploadBtn.addEventListener('click', () => dom.uploadInput.click());
  dom.uploadInput.addEventListener('change', async () => {
    const file = dom.uploadInput.files[0];
    dom.uploadInput.value = '';
    if (!file || busy() || model.elements.length >= MAX_ELEMENTS) return;
    dom.error.textContent = '';
    loading = true;
    refresh();
    try {
      const { image } = await loadElementImage(file);
      const index = model.elements.length;
      const element = {
        id: crypto.randomUUID ? crypto.randomUUID() : `el-${Date.now()}-${index}`,
        name: file.name, image, center: { x: 0.5 + (index % 4) * 0.04, y: 0.5 + (index % 4) * 0.04 }, sizePercent: DEFAULT_ELEMENT_SIZE,
      };
      model.elements = [...model.elements, element];
      selectedId = element.id;
      mode = 'element';
    } catch (error) {
      dom.error.textContent = error.message || '无法读取图片';
    } finally {
      loading = false;
      refresh();
    }
  });
  dom.elementSelect.addEventListener('change', () => { selectedId = dom.elementSelect.value; refresh(); });
  dom.sizeInput.addEventListener('input', () => {
    const size = Math.min(MAX_ELEMENT_SIZE, Math.max(MIN_ELEMENT_SIZE, Number(dom.sizeInput.value) || DEFAULT_ELEMENT_SIZE));
    model.elements = model.elements.map(item => (item.id === selectedId ? { ...item, sizePercent: size } : item));
    refresh();
  });
  dom.removeBtn.addEventListener('click', () => {
    model.elements = model.elements.filter(item => item.id !== selectedId);
    selectedId = model.elements.length ? model.elements[model.elements.length - 1].id : '';
    refresh();
  });
  dom.applyBtn.addEventListener('click', () => { if (!busy()) onApply(snapshot()); });
  dom.cancelBtn.addEventListener('click', () => onCancel());

  function snapshot() {
    return { strokes: model.strokes.map(s => ({ ...s, points: s.points.map(p => ({ ...p })) })), labels: { ...model.labels }, elements: model.elements.map(e => ({ ...e, center: { ...e.center } })) };
  }

  return {
    /**
     * Open with an existing layout (editable) or an empty one. `size` is the canvas size in pixels.
     * `purpose` 'expansion' plans a tile from its neighbours; `layers` are those neighbours
     * ({ url, offsetX, offsetY, drawWidth, drawHeight } in canvas pixels), drawn on top.
     */
    open(layout, size, handlers, { purpose = 'initial', layers = [] } = {}) {
      width = size.width;
      height = size.height;
      onApply = handlers.onApply;
      onCancel = handlers.onCancel;
      overlays = layers;
      const initial = purpose === 'initial';
      if (dom.title) dom.title.textContent = initial ? '规划首张地图布局' : '绘制扩图布局';
      if (dom.note) dom.note.textContent = initial ? '在空白画布上规划道路、河流和建筑，生成时会按布局填满整张地图。' : '相邻图块的接缝会盖住重叠的标记和图片元素。';
      dom.svg.setAttribute('aria-label', initial ? '首张地图布局画布' : '扩图布局画布');
      model.strokes = (layout?.strokes ?? []).map(s => ({ ...s, points: s.points.map(p => ({ ...p })) }));
      model.labels = { ...(layout?.labels ?? {}) };
      model.elements = (layout?.elements ?? []).map(e => ({ ...e, center: { ...e.center } }));
      mode = model.elements.length ? 'element' : 'brush';
      selectedId = model.elements.length ? model.elements[model.elements.length - 1].id : '';
      colorId = LAYOUT_COLORS[0].id;
      widthPercent = DEFAULT_BRUSH_PERCENT;
      brushPointer = draft = hover = active = moving = dragPreview = null;
      loading = false;
      dom.error.textContent = '';
      dom.meaning.value = '';
      refresh();
    },
    /** Drop any half-finished gesture, e.g. when the dialog is closed with Escape. */
    reset() { brushPointer = draft = hover = active = moving = dragPreview = null; },
    /** Draw a layout onto a canvas context (used to build the reference image). */
    draw: drawLayout,
  };
}
