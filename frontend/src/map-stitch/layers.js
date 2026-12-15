// Map layers, their generation prompts and the custom-layering presets, following the original
// page's current version (map-stitch2 ff4db17e2075c95f). Every derived layer is generated on its
// own from the tile's overall image: generating one layer never starts another.

export const LAYERS = ['overall', 'surface', 'object', 'other1', 'other2'];
/** Derived layers: everything except the overall image. Also the bottom-to-top overlay order. */
export const DERIVED_LAYERS = ['surface', 'object', 'other1', 'other2'];
export const LAYER_LABELS = { overall: '整体层', surface: '地表层', object: '蒙版层', other1: '其他层1', other2: '其他层2' };
/** Short names for buttons: 生成地表, 生成蒙版 … */
export const LAYER_SHORT = { overall: '整体', surface: '地表', object: '蒙版', other1: '其他层1', other2: '其他层2' };

// Defaults copied from the original page (ps, ql). The other layers are empty: an empty prompt
// means "do not generate this layer".
export const DEFAULT_LAYER_PROMPTS = {
  surface: '请基于已经生成的场景，让场景只剩下场地，包括树木也一并除去，但是不包括地面和草地。',
  object: '提取物件，把参考图中的建筑物物件和树木在保持布局不变的情况下提取，没有显示出来的建筑不需要补全，不要提取水面、地面，草地，石板路，杂物，碎石，废料，车以及建筑物的影子，最后生成的图片背景必须为透明，提取的物件不要有阴影，边缘清晰。背景透明。',
  other1: '',
  other2: '',
};

/**
 * The layers one 「分层生成」 request asks for: 地表层 and 蒙版层 always (an empty prompt falls back
 * to the default), 其他层 only when they have a prompt.
 */
export function layerGenerationPlan(layerPrompts) {
  return DERIVED_LAYERS
    .map(layer => ({ layer, label: LAYER_LABELS[layer], prompt: String(layerPrompts[layer] || '').trim() || DEFAULT_LAYER_PROMPTS[layer] }))
    .filter(item => item.prompt);
}

/** One request, several images: the original page's layer prompt (kp), in plan order. */
export function layerGenerationPrompt(plan) {
  return [
    `地图分层。以参考地图为基础，按下面顺序分别返回 ${plan.length} 张独立图片，每张只包含指定图层。`,
    ...plan.map((item, index) => `${index + 1}. ${item.label}：${item.prompt}`),
    '每张使用与原图相同的整幅画布，保持视角、比例、画风和像素坐标，使图层可以与原图对齐。补齐地面层被物件遮挡的连续纹理，地面层上方各层的空白区域用透明背景。每个物件只出现在对应层级，分别返回图片，不要拼图或添加文字和边框。',
  ].join('\n');
}

// ------------------------------------------------------------------ custom layering presets
export const LAYERING_PRESETS = [
  { value: 'default', label: '默认' },
  { value: 'indoor', label: '室内预设' },
  { value: 'outdoor', label: '室外预设' },
  { value: 'custom', label: '自定义' },
];
export const PRESET_LAYERS = {
  indoor: ['地面 · 地板、地砖、地毯', '固定结构 · 墙体、门窗、柱子、楼梯', '家具 · 床、桌椅、柜子、炉灶', '装饰与小物 · 灯具、挂画、植物、桌面摆件'],
  outdoor: ['基础地形 · 土地、草地、道路、水面', '地形结构 · 崖壁、台阶、桥梁、围栏', '大型物件 · 建筑、树干、巨石', '前景与遮挡物 · 树冠、垂枝、路灯、旗帜'],
};
export const PRESET_HINTS = {
  default: '使用设置里的分层生成提示词，未填写提示词的其他层会跳过。',
  indoor: '按从底层到顶层的顺序分层。',
  outdoor: '按从底层到顶层的顺序分层。',
  custom: '从底层到顶层填写四行，每行一个图层。',
};
export const CUSTOM_LAYER_COUNT = 4;

/**
 * One request per layer, so each prompt asks for exactly one layer of the stack. The wording follows
 * the original page's layering prompt (Xg), narrowed to the i-th layer.
 */
export function stackLayerPrompt(layers, index) {
  const total = layers.length;
  return [
    `地图分层。参考地图从底层到顶层共分为 ${total} 个图层：`,
    ...layers.map((text, i) => `${i + 1}. ${text}`),
    `本次只返回第 ${index + 1} 层「${layers[index]}」，画面中只包含这一层的内容。`,
    '使用与原图相同的整幅画布，保持原有视角、比例、画风及像素坐标，叠放后能对齐原图。' +
      (index === 0 ? '补齐被上层物件遮住的连续纹理。' : '不属于这一层的部分使用透明背景。') +
      '不要添加图层文字或边框。',
  ].join('\n');
}

/**
 * The requests a layering run makes, in bottom-to-top order: [{ label, prompt, suggested }].
 * `suggested` is the layer the result is written to unless the user picks another one.
 */
export function layeringPlan(preset, layerPrompts, customRows = []) {
  if (preset === 'default') {
    return DERIVED_LAYERS
      .filter(layer => String(layerPrompts[layer] || '').trim())
      .map(layer => ({ label: LAYER_LABELS[layer], prompt: String(layerPrompts[layer]).trim(), suggested: layer }));
  }
  const rows = preset === 'custom' ? customRows.map(row => String(row || '').trim()) : PRESET_LAYERS[preset] || [];
  if (rows.length !== CUSTOM_LAYER_COUNT || rows.some(row => !row)) return [];
  return rows.map((label, index) => ({ label, prompt: stackLayerPrompt(rows, index), suggested: DERIVED_LAYERS[index] }));
}

// ------------------------------------------------------------------ prompt settings (localStorage)
const SETTINGS_KEY = 'mediaforge.mapStitch.prompts';

/** { expand, layers: { surface, object, other1, other2 } }. Empty expand means the built-in default. */
export function loadPromptSettings(defaults) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch { saved = {}; }
  const layers = { ...DEFAULT_LAYER_PROMPTS };
  for (const layer of DERIVED_LAYERS) if (typeof saved.layers?.[layer] === 'string') layers[layer] = saved.layers[layer];
  return { expand: typeof saved.expand === 'string' && saved.expand.trim() ? saved.expand : defaults.expand, layers };
}

export function savePromptSettings(settings) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode: not remembered */ }
}
