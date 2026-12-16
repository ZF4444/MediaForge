// AI generation for the map stitch page. Everything goes through the shared canvas image task
// queue (POST /api/map-stitch/image-tasks, then poll GET /api/canvas-image-tasks/{id}), so model
// permission, budget checks and worker scheduling are the same as in the canvas.

import { apiJson } from '../services/http.js';
import { getAiResources, uploadReferenceImage } from '../services/pose-studio.js';
import { heldKeys, pending, refEntry, resultEntry } from './cleanup.js';

/** Map frames offered in the custom generate dialog, with the pixel size used for the layout canvas. */
export const ASPECT_RATIOS = [
  { value: '16:9', label: '横向 16:9', width: 1600, height: 900 },
  { value: '1:1', label: '方形 1:1', width: 1024, height: 1024 },
  { value: '9:16', label: '竖向 9:16', width: 900, height: 1600 },
  { value: '4:3', label: '横向 4:3', width: 1600, height: 1200 },
  { value: '3:4', label: '竖向 3:4', width: 1200, height: 1600 },
];
export const STANDARD_RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9']);
export const aspectOf = ratio => ASPECT_RATIOS.find(item => item.value === ratio) || ASPECT_RATIOS[0];

export const DEFAULT_RESOLUTION = '4k';
export const DEFAULT_RATIO = '16:9';
/** run_settings for a task. A ratio outside the standard set falls back to 16:9 instead of being rejected. */
export const runSettingsFor = (ratio, resolution = DEFAULT_RESOLUTION) => ({
  resolution,
  ratio: STANDARD_RATIOS.has(ratio) ? ratio : DEFAULT_RATIO,
});

// Exact output presets for gemini-nano-banana-3 (Google Cloud's image generation guide).
export const MAP_IMAGE_FORMATS = {
  '4k': { '16:9': [5440, 3060], '1:1': [4096, 4096], '9:16': [3060, 5440], '4:3': [4672, 3504], '3:4': [3504, 4672] },
  '8k': { '16:9': [10880, 6120], '1:1': [8192, 8192], '9:16': [6120, 10880], '4:3': [9344, 7008], '3:4': [7008, 9344] },
};

export function mapImageFormat(width, height) {
  for (const [resolution, ratios] of Object.entries(MAP_IMAGE_FORMATS)) {
    for (const [ratio, [w, h]] of Object.entries(ratios)) {
      if (width === w && height === h) return { ratio, resolution, width, height };
    }
  }
  return null;
}

const POLL_INTERVAL_MS = 2000;
const POLL_LIMIT = 900; // 30 minutes at 2s
const FAILED_STATUSES = new Set(['failed', 'interrupted', 'timed_out', 'cancelled']);

export const PERSPECTIVES = [
  { value: 'topdown', label: '俯视', hint: 'top-down', describe: '正交俯视地图视角（top-down）' },
  { value: 'isometric', label: '45° 等距', hint: 'isometric 45-degree', describe: '45° 等距地图视角（isometric），正交投影' },
  { value: 'side', label: '横版', hint: 'side-scrolling', describe: '横版游戏的正交前视图（front elevation），镜头水平正对场景' },
];

// Default base prompt for tile expansion (the original page's 45° text, chosen by the user for every tile).
export const EXPAND_PROMPT = '您是一名非常专业的场景画师，擅长绘画isolate场景大地图。 用户会上传一张只有边缘有内容的图片，你将参考图片边缘的内容，补全图中所有透明像素的范围内的图像。整个补全区域保持高分辨率细节和清晰的聚焦，与原图风格统一但更加锐利。 同时您也将结合用户的需求进行补全。 图片无透视感，图片保持高分辨率细节 (high-resolution details), 纹理清晰 (clear textures), 锐利轮廓 (sharp outlines), 细节丰富 (intricate details), 清晰聚焦 (sharp focus)，所有建筑和构筑物都正朝镜头。场景中没有人物、烟雾，看不到远景和天空，不要出现正朝镜头的建筑和构筑物，画面不会因为远景有色差和模糊，自然过渡不同地形';

export function perspectiveHint(value) {
  return PERSPECTIVES.find(item => item.value === value)?.hint || 'top-down';
}

export function expandPrompt(perspective, extra = '', base = EXPAND_PROMPT) {
  const head = String(base || '').trim() || EXPAND_PROMPT;
  return [head, `Perspective: ${perspectiveHint(perspective)}`, String(extra || '').trim()].filter(Boolean).join('\n');
}

export const MAX_STYLE_REFERENCES = 3;
export const MAX_ART_STYLE_LENGTH = 1200;
export const STYLE_REFERENCE_PROMPT = 'Style reference: up to three additional reference images are provided after the map-stitch template. Use those additional images only for art style, color palette, theme, lighting, material language, and overall mood. Keep the first image as the structural template and preserve the requested tile canvas.';

/**
 * Prompt for one tile from the "AI生成" dialog, in the original page's order:
 * base, this time's request, art style, layout, then the style reference note.
 */
export function tilePrompt({ base, extra = '', artStyle = '', layoutText = '', styleCount = 0 }) {
  let text = String(base || '').trim() || EXPAND_PROMPT;
  const request = String(extra || '').trim();
  if (request) text += `\n\nAdditional user request for this tile: ${request}`;
  const style = String(artStyle || '').trim();
  if (style) text += `\n\nArt style for this tile (visual treatment only; preserve the map template, requested viewpoint and layout): ${style}`;
  if (layoutText) text += `\n\n${layoutText}`;
  if (styleCount > 0) text += `\n\n${STYLE_REFERENCE_PROMPT}`;
  return text;
}

/**
 * Prompt for the base map (the original page's custom prompt): the description, then the perspective.
 * The layout legend and element positions follow when a layout was planned.
 */
export function basePrompt({ perspective, details, layoutText = '' }) {
  const text = String(details || '').trim();
  if (!text) throw new Error('请填写地图描述');
  const view = PERSPECTIVES.find(item => item.value === perspective)?.describe || PERSPECTIVES[0].describe;
  return [`${text}\n\n地图视角：${view}。`, layoutText].filter(Boolean).join('\n\n');
}

/** Enabled image models, grouped by connection. RunningHub apps use a different task path and are skipped. */
export async function loadImageModels() {
  const data = await getAiResources('map_stitch');
  const connections = new Map((data.connections || []).map(item => [item.id, item]));
  return (data.models || [])
    .filter(model => model.kind === 'image')
    .map(model => ({
      id: model.id,
      connectionId: model.connection_id,
      connectionName: connections.get(model.connection_id)?.name || model.connection_id,
      protocol: String(connections.get(model.connection_id)?.protocol || '').toLowerCase(),
      label: model.alias || model.upstream_model,
      upstream: model.upstream_model,
    }))
    .filter(model => model.protocol !== 'runninghub');
}

export const REFERENCE_PURPOSE = 'map-stitch-ref'; // must match MAP_STITCH_REF_SOURCE on the server

/**
 * Upload a blob as a reference image and return the {url,name,role} object the task API expects.
 * The file is queued for deletion before this returns, so even a crash right afterwards leaves a
 * record for the next page load to sweep.
 */
export async function uploadReference(blob, name) {
  const ref = await uploadReferenceImage(blob, name, { purpose: REFERENCE_PURPOSE });
  if (ref.file_id) {
    // Held while its task runs: another task finishing must not delete a file this one still needs.
    const entry = refEntry(ref.file_id);
    heldKeys.add(entry.key);
    await pending.add([entry]);
  }
  return { url: ref.url, name: ref.name, role: 'image', file_id: ref.file_id };
}

/** The task that used these references is over (done, failed or abandoned); let the sweep delete them. */
export function releaseReferences(references = []) {
  for (const ref of references) if (ref?.file_id) heldKeys.delete(refEntry(ref.file_id).key);
}

export class GenerationAborted extends Error {
  constructor() { super('已取消'); this.name = 'GenerationAborted'; }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new GenerationAborted()); }, { once: true });
});

async function pollTask(taskId, signal, onStatus) {
  for (let i = 0; i < POLL_LIMIT; i++) {
    await sleep(POLL_INTERVAL_MS, signal);
    if (signal?.aborted) throw new GenerationAborted();
    const task = await apiJson(`/api/canvas-image-tasks/${encodeURIComponent(taskId)}`);
    onStatus?.(task.status);
    if (task.status === 'succeeded') return task;
    if (FAILED_STATUSES.has(task.status)) {
      const error = new Error(task.error || '生成失败');
      error.code = task.error_code || '';
      error.status = task.status_code;
      throw error;
    }
  }
  throw new Error('生成超时，请稍后到画布历史中查看结果');
}

/**
 * Submit one image task and wait for it. Returns the generated image URL.
 * `signal` only stops waiting: the queue has no user-facing cancel, so a submitted task still runs
 * on the server and is billed.
 */
export async function generateImage({ model, prompt, references = [], ratio = DEFAULT_RATIO, resolution = DEFAULT_RESOLUTION, signal, onStatus }) {
  try {
    return await submitAndWait({ model, prompt, references, ratio, resolution, signal, onStatus });
  } finally {
    // Reaches here after success, failure and abort alike.
    releaseReferences(references);
  }
}

async function submitAndWait({ model, prompt, references, ratio, resolution, signal, onStatus }) {
  if (!model?.id) throw new Error('请先选择图片模型');
  if (signal?.aborted) throw new GenerationAborted();
  const body = {
    prompt,
    connection_id: model.connectionId,
    model_id: model.id,
    resource_id: '',
    run_settings: runSettingsFor(ratio, resolution),
    reference_images: references,
  };
  const submitted = await apiJson('/api/map-stitch/image-tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const taskId = submitted?.task_id;
  if (!taskId) throw new Error('任务提交失败：服务端未返回任务编号');
  onStatus?.('queued');
  const task = await pollTask(taskId, signal, onStatus);
  // A Gemini model can return several images for one request (layer generation asks for that);
  // every one of them is kept in order.
  const items = task.result?.image_items || [];
  const urls = task.result?.images || [];
  const images = Array.from({ length: Math.max(items.length, urls.length) }, (_, index) => {
    const url = urls[index] || items[index]?.url;
    const fileId = items[index]?.file_id;
    return url ? { url, cleanup: fileId ? resultEntry(taskId, fileId) : null } : null;
  }).filter(Boolean);
  if (!images.length) throw new Error('生成完成但没有返回图片');
  // Queue the server copies right away; each is removed once the browser has its own copy.
  const entries = images.map(image => image.cleanup).filter(Boolean);
  if (entries.length) {
    // Held until the caller confirms the browser has the image (fetchResult / releaseResult).
    entries.forEach(entry => heldKeys.add(entry.key));
    await pending.add(entries);
  }
  return { url: images[0].url, taskId, cleanup: images[0].cleanup, images };
}

export async function fetchImageBlob(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`图片下载失败（${response.status}）`);
  return response.blob();
}

/**
 * Download a generated image and release its server copy for deletion once the caller has decoded
 * it. `decode` must throw if the bytes are unusable; then the copy stays held and queued, so a
 * later sweep (or a retry) still has the file.
 */
export async function fetchResult(generated, decode, signal) {
  const blob = await fetchImageBlob(generated.url, signal);
  const value = await decode(blob);
  if (generated.cleanup) heldKeys.delete(generated.cleanup.key);
  return value;
}

/** Every image of a task, in the order the model returned them. Each is released once decoded. */
export async function fetchResults(generated, decode, signal) {
  const values = [];
  for (const [index, image] of (generated.images || [generated]).entries()) {
    const value = await decode(await fetchImageBlob(image.url, signal), index);
    if (image.cleanup) heldKeys.delete(image.cleanup.key);
    values.push(value);
  }
  return values;
}

/** The caller gave up on a result (stopped, project replaced): release it so the sweep removes it. */
export function releaseResult(generated) {
  for (const image of generated?.images || (generated ? [generated] : [])) {
    if (image?.cleanup) heldKeys.delete(image.cleanup.key);
  }
}
