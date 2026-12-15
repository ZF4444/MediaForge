// Pure data model of the layout planner. No DOM here, so it can be unit tested.
//
// A layout is { strokes, labels, elements }:
//   strokes  - { mode, colorId, widthPercent, points:[{x,y}] }, points normalised to 0..1
//   labels   - { [colorId]: "what this colour means" }, optional user overrides
//   elements - { id, name, image, center:{x,y}, sizePercent }, images placed on the canvas
// Normalised points keep a layout valid when the aspect ratio changes.

export const LAYOUT_COLORS = [
  { id: 'road', color: '#FFB000', name: '橙色', label: '道路' },
  { id: 'water', color: '#00B8FF', name: '蓝色', label: '河流' },
  { id: 'greenery', color: '#00D66B', name: '绿色', label: '植被' },
  { id: 'building', color: '#FF416B', name: '红色', label: '建筑' },
  { id: 'area', color: '#A463FF', name: '紫色', label: '广场' },
];

export const LAYOUT_MODES = [
  { value: 'brush', label: '画笔', hint: '按住拖动画线，适合画道路或河流。' },
  { value: 'free-area', label: '封闭区域', hint: '按住拖出轮廓，松开后自动闭合并填充。' },
  { value: 'rectangle', label: '矩形', hint: '从一个角拖到对角，松开后填充矩形。' },
  { value: 'circle', label: '圆形', hint: '从圆心向外拖到圆边，松开后填充。' },
  { value: 'ellipse', label: '椭圆', hint: '从外接矩形的一角拖到对角，松开后填充椭圆。' },
  { value: 'polygon', label: '多边形', hint: '逐点点击添加顶点，点回起点或按「完成多边形」闭合填充。' },
  { value: 'element', label: '摆放元素', hint: '拖动图片定位，滑块可按比例缩放。' },
];

export const MAX_ELEMENTS = 8;
export const MIN_ELEMENT_SIZE = 4;
export const MAX_ELEMENT_SIZE = 100;
export const DEFAULT_ELEMENT_SIZE = 26;
export const DEFAULT_BRUSH_PERCENT = 4;
export const MIN_BRUSH_PERCENT = 1;
export const MAX_BRUSH_PERCENT = 20;
export const MAX_LABEL_LENGTH = 60;
/** A polygon closes when a click lands within this many screen pixels of its first vertex. */
export const POLYGON_CLOSE_RADIUS_PX = 12;

export const colorById = id => LAYOUT_COLORS.find(item => item.id === id) || LAYOUT_COLORS[0];

/** Pixel rectangle of an element: sized by its image's aspect ratio, clamped inside the canvas. */
export function elementRect(element, width, height) {
  const image = element.image;
  const ratio = image.naturalWidth / image.naturalHeight;
  const w = (Math.min(width, height * ratio) * element.sizePercent) / 100;
  const h = w / ratio;
  return {
    x: Math.max(0, Math.min(width - w, element.center.x * width - w / 2)),
    y: Math.max(0, Math.min(height - h, element.center.y * height - h / 2)),
    width: w,
    height: h,
  };
}

/** A stroke scaled to canvas pixels. widthPercent is a share of the shorter canvas side. */
export function strokePixels(stroke, width, height) {
  return {
    color: colorById(stroke.colorId).color,
    lineWidth: (Math.min(width, height) * stroke.widthPercent) / 100,
    points: stroke.points.map(point => ({ x: point.x * width, y: point.y * height })),
  };
}

/**
 * SVG path of a filled shape, or '' when the shape is degenerate.
 * Free areas and polygons need at least three points that are not on one line.
 */
export function shapePath(mode, points) {
  if (mode === 'brush' || points.length < 2) return '';
  const first = points[0];
  if (mode === 'free-area' || mode === 'polygon') {
    const second = points[1];
    const spread = points.slice(2).some(p => Math.abs((second.x - first.x) * (p.y - first.y) - (second.y - first.y) * (p.x - first.x)) > 1e-6);
    return spread ? `M ${points.map(p => `${p.x} ${p.y}`).join(' L ')} Z` : '';
  }
  const last = points[points.length - 1];
  const dx = last.x - first.x;
  const dy = last.y - first.y;
  if (mode === 'rectangle') return dx && dy ? `M ${first.x} ${first.y} H ${last.x} V ${last.y} H ${first.x} Z` : '';
  const radius = Math.hypot(dx, dy);
  const rx = mode === 'circle' ? radius : Math.abs(dx) / 2;
  const ry = mode === 'circle' ? radius : Math.abs(dy) / 2;
  const cx = mode === 'circle' ? first.x : (first.x + last.x) / 2;
  const cy = mode === 'circle' ? first.y : (first.y + last.y) / 2;
  if (!rx || !ry) return '';
  const left = cx - rx;
  const right = cx + rx;
  return `M ${left} ${cy} A ${rx} ${ry} 0 1 0 ${right} ${cy} A ${rx} ${ry} 0 1 0 ${left} ${cy} Z`;
}

/** Whether a stroke is worth keeping: brush strokes always, shapes only when they enclose an area. */
export function isUsableStroke(stroke) {
  if (stroke.mode === 'brush') return stroke.points.length > 0;
  return Boolean(shapePath(stroke.mode, stroke.points));
}

/** Meaning of a colour: the user's override, else the default. */
export function meaningOf(labels, colorId) {
  const custom = String(labels?.[colorId] ?? '').trim();
  return custom || colorById(colorId).label;
}

const percent = (value, whole) => `${Math.round((value / whole) * 1000) / 10}%`;

/**
 * Prompt text describing the layout, appended after the map description.
 * The legend lists only colours that are actually used. `purpose` is 'initial' for the first map
 * and 'expansion' for a tile generated from its neighbours (the original page's two wordings).
 */
export function layoutPrompt(layout, width, height, purpose = 'initial') {
  const initial = purpose === 'initial';
  if (!layout) return '';
  const parts = [];
  if (layout.strokes?.length) {
    const used = new Set(layout.strokes.map(stroke => stroke.colorId));
    const legend = LAYOUT_COLORS.filter(item => used.has(item.id)).map(item => `${item.name}（${item.color}）代表${meaningOf(layout.labels, item.id)}`).join('；');
    parts.push(`本次${initial ? '地图' : '扩图'}的布局图例：${legend}。第一张图中的彩色笔迹是布局引导，笔迹覆盖的区域与其余透明区域都需要生成。线条引导元素的位置、走向和大致宽度，让道路、河流等自然衔接。填充色块引导元素覆盖的区域，按色块的轮廓和范围生成。将笔迹完全替换成场景内容，成图中不要出现引导色线、标记或图例文字。`);
  }
  if (layout.elements?.length) {
    const list = layout.elements.map((element, index) => {
      const rect = elementRect(element, width, height);
      return `${index + 1}：左 ${percent(rect.x, width)}，上 ${percent(rect.y, height)}，宽 ${percent(rect.width, width)}，高 ${percent(rect.height, height)}`;
    }).join('；');
    parts.push(`第一张图含有用户上传并定位的图片元素，其范围以画布左上角为原点：${list}。在各自位置保留主体的轮廓、辨识特征和大致大小，并重绘周围地面、接触阴影和边缘，使元素融入地图。统一视角、色调和光照，融合图片底色与边框。已摆放的图片元素及其周边属于可生成区域。`);
  }
  if (!parts.length) return '';
  parts.push(initial ? '按布局生成完整的第一张地图，透明区域也需要填满场景。保持所选视角、画幅比例和画风。' : '保留已有地图的重叠边缘，保持当前视角和画布尺寸。');
  return parts.join('\n\n');
}

/** Number of things the user drew or placed: strokes plus elements. */
export const layoutSize = layout => (layout?.strokes?.length ?? 0) + (layout?.elements?.length ?? 0);

/** Draw the layout onto a 2D context; this image is sent to the model as the first reference. */
export function drawLayout(ctx, layout, width, height) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const stroke of layout.strokes) {
    const { color, lineWidth, points } = strokePixels(stroke, width, height);
    if (stroke.mode !== 'brush') {
      const path = shapePath(stroke.mode, points);
      if (path) {
        ctx.fillStyle = color;
        ctx.fill(new Path2D(path), 'evenodd');
      }
      continue;
    }
    const first = points[0];
    if (!first) continue;
    ctx.beginPath();
    if (points.length === 1) {
      ctx.fillStyle = color;
      ctx.arc(first.x, first.y, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.moveTo(first.x, first.y);
      for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
      ctx.stroke();
    }
  }
  for (const element of layout.elements ?? []) {
    const rect = elementRect(element, width, height);
    ctx.drawImage(element.image, rect.x, rect.y, rect.width, rect.height);
  }
}
