import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYER_PROMPTS, DEFAULT_MEMORY_LIMIT_MB, DERIVED_LAYERS, LAYERS, LAYER_LABELS, PRESET_LAYERS, layerGenerationPlan, layerGenerationPrompt, layeringPlan, loadMemoryLimit, loadPromptSettings, normalizeMemoryLimit, saveMemoryLimit, savePromptSettings,
} from '../src/map-stitch/layers.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');
const main = src('map-stitch/main.js');
const html = src('pages/map-stitch/index.html');
const fn = name => {
  const start = main.indexOf(`function ${name}(`);
  const rest = main.slice(start + 1);
  return main.slice(start, start + 1 + rest.search(/\n(?:async function|function|const|let|\$\(|\/\/ -{10})/));
};

describe('map layers', () => {
  it('are overall, surface, mask and two other layers; no black or white layer', () => {
    expect(LAYERS).toEqual(['overall', 'surface', 'object', 'other1', 'other2']);
    expect(Object.values(LAYER_LABELS)).toEqual(['整体层', '地表层', '蒙版层', '其他层1', '其他层2']);
    expect(main).not.toMatch(/'black'|'white'|applyMatte|buildMask|黑底层|白底层/);
  });

  it('use the original page defaults; the other layers start empty', () => {
    expect(DEFAULT_LAYER_PROMPTS.surface).toContain('让场景只剩下场地');
    expect(DEFAULT_LAYER_PROMPTS.surface.endsWith('不包括地面和草地。')).toBe(true);
    expect(DEFAULT_LAYER_PROMPTS.object).toContain('最后生成的图片背景必须为透明');
    expect(DEFAULT_LAYER_PROMPTS.other1).toBe('');
    expect(DEFAULT_LAYER_PROMPTS.other2).toBe('');
  });

  it('are generated together by one 分层生成 request: 地表、蒙版 and the 其他层 with a prompt', () => {
    expect(layerGenerationPlan(DEFAULT_LAYER_PROMPTS).map(item => item.layer)).toEqual(['surface', 'object']);
    const plan = layerGenerationPlan({ ...DEFAULT_LAYER_PROMPTS, surface: '', other2: '旗帜' });
    expect(plan.map(item => item.layer)).toEqual(['surface', 'object', 'other2']);
    expect(plan[0].prompt).toBe(DEFAULT_LAYER_PROMPTS.surface);
    const prompt = layerGenerationPrompt(plan);
    expect(prompt.split('\n')[0]).toBe('地图分层。以参考地图为基础，按下面顺序分别返回 3 张独立图片，每张只包含指定图层。');
    expect(prompt).toContain('3. 其他层2：旗帜');
    const body = fn('requestLayerImages');
    expect(body.match(/generateImage\(/g)).toHaveLength(1);
    expect(body).toContain('if (count !== plan.length) throw');
    expect(fn('generateLayers')).toContain('plan.forEach((item, index) => setLayerImage(item.layer, key, entries[index]))');
    expect(fn('runLayering').match(/requestLayerImages\(/g)).toHaveLength(1);
    expect(main).not.toMatch(/function generateLayer\(|tile-generate-layer'/);
  });

  it('show upload, download, generate and unload for the current layer on a tile', () => {
    const body = fn('layerButtons');
    for (const action of ['tile-upload', 'tile-layer-download', 'tile-layering', 'tile-layer-remove']) expect(body).toContain(`'${action}'`);
    expect(body).toContain("'分层生产'");
    expect(fn('actionsHtml')).toContain("'tile-layering', '分层生产'");
    expect(main).not.toContain("'tile-generate-layers'");
    expect(html).toContain('<span>分层生成</span>');
    expect(main).toMatch(/case 'tile-upload': pendingUpload = \{ key, layer: state\.activeLayer \}/);
  });

  it('stack 叠加显示 by layer across the whole map, as on the original page', () => {
    expect(fn('renderLayerTabs')).toContain('data-ms-action="toggle-overlay"');
    expect(main).toContain("case 'toggle-overlay': state.overlay = !state.overlay; render(); break;");
    const body = fn('overlayHtml');
    // One container per layer, bottom to top; each holds that layer of every tile.
    expect(body).toMatch(/const layers = LAYERS\.map\(layer => \{\s*const items = tiles\.map/);
    expect(body).toContain('state.hiddenTiles[key]');
    expect(body).toContain('stageImageAttribute(key, layer, item)');
    expect(main).toContain('const parts = state.overlay ? [overlayHtml(info)] : [];');
    // Tiles draw no image of their own while the preview is shown.
    expect(main).toContain('if (entry && !state.overlay) {');
    const css = src('pages/map-stitch/page.css');
    expect(css).toMatch(/\.ms-overlay, \.ms-overlay-layer \{[^}]*pointer-events:none/);
  });
});

describe('prompt settings', () => {
  // The test runner has no DOM storage; a Map-backed stand-in is enough here.
  beforeEach(() => {
    const store = new Map();
    globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), clear: () => store.clear() };
  });
  afterEach(() => { delete globalThis.localStorage; });

  it('fall back to the defaults and round-trip through localStorage', () => {
    expect(loadPromptSettings({ expand: 'E' })).toEqual({ expand: 'E', layers: DEFAULT_LAYER_PROMPTS });
    savePromptSettings({ expand: 'MY', layers: { ...DEFAULT_LAYER_PROMPTS, other1: '树冠' } });
    const loaded = loadPromptSettings({ expand: 'E' });
    expect(loaded.expand).toBe('MY');
    expect(loaded.layers.other1).toBe('树冠');
  });

  it('are edited in a settings dialog with the image prompt and four layer prompts', () => {
    expect(html).toMatch(/id="settingsBtn"[^>]*data-ms-action="open-settings"/);
    expect(html).toContain('生图提示词');
    expect(html).toContain('分层生成提示词');
    expect(fn('openSettings')).toContain('DERIVED_LAYERS.map');
    expect(fn('openSettings')).toContain('data-ms-action="reset-layer-prompt" data-ms-value="${layer}"');
    expect(main).toContain("case 'reset-layer-prompt': $(`settingsLayer-${target.dataset.msValue}`).value = DEFAULT_LAYER_PROMPTS[target.dataset.msValue] ?? ''; break;");
    expect(main).toContain("expandPrompt(state.perspective, '', prompts.expand)");
    expect(main).not.toMatch(/expandPrompt\(state\.perspective\)[;)]/);
  });
});

describe('memory limit setting', () => {
  beforeEach(() => {
    const store = new Map();
    globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), clear: () => store.clear() };
  });
  afterEach(() => { delete globalThis.localStorage; });

  it('defaults to 4096 MB and round-trips through localStorage', () => {
    expect(DEFAULT_MEMORY_LIMIT_MB).toBe(4096);
    expect(loadMemoryLimit()).toBe(4096);
    saveMemoryLimit(8192);
    expect(loadMemoryLimit()).toBe(8192);
  });

  it('falls back to the default for empty, non-numeric or out-of-range values', () => {
    for (const bad of ['', 'abc', null, undefined, 0, -1, 511, 32769]) expect(normalizeMemoryLimit(bad)).toBe(4096);
    expect(normalizeMemoryLimit(512)).toBe(512);
    expect(normalizeMemoryLimit(32768)).toBe(32768);
    localStorage.setItem('mediaforge.mapStitch.memoryLimitMb', 'oops');
    expect(loadMemoryLimit()).toBe(4096);
  });

  it('is edited beside the generation controls and drives the warning and every generation guard', () => {
    expect(html).toMatch(/class="ms-panel ms-select-panel"[\s\S]*?id="memoryLimitInput"/);
    expect(main).toContain("$('memoryLimitInput').value = memoryLimitMb");
    expect(fn('updateMemoryLimit')).toContain('saveMemoryLimit(limit)');
    expect(fn('updateMemoryLimit')).toContain('updateStats()');
    expect(fn('guardGeneration')).toContain('memoryMb() > memoryLimitMb');
    expect(fn('updateStats')).toContain('mem > memoryLimitMb');
    expect(main).not.toMatch(/\bMEMORY_WARN_MB\b|\bMEMORY_LIMIT_MB\b/);
  });
});

describe('auto expand responsiveness', () => {
  it('paints the running state before the first tile templates are drawn', () => {
    const body = fn('autoExpand');
    const start = body.indexOf('updateTaskInfo();');
    const paint = body.indexOf('await nextPaint();');
    const loop = body.indexOf('while (');
    expect(start).toBeGreaterThan(-1);
    expect(paint).toBeGreaterThan(start);
    expect(loop).toBeGreaterThan(paint);
    // A hidden tab never fires requestAnimationFrame, so a timer must settle the wait too.
    expect(main).toMatch(/const nextPaint = \(\) => new Promise[\s\S]*?requestAnimationFrame/);
    expect(main).toMatch(/const nextPaint = \(\) => new Promise[\s\S]*?setTimeout\(done, 100\)/);
  });
});

describe('auto expand round start', () => {
  it('marks the round busy and repaints once, then starts the tiles one paint apart', () => {
    const body = fn('autoExpand');
    expect(body).toContain("batch.forEach(key => setBusy(`overall:${key}`, true, '准备中'));");
    expect(body).toContain('generateTile(key, { silent: true, prepared: true, signal: roundSignal })');
    expect(body.indexOf('render();', body.indexOf('setBusy(`overall:${key}`, true'))).toBeLessThan(body.indexOf('running.push(runTile(key))'));
    // Before every tile, the first included: its template drawing must not delay the "准备中" paint.
    expect(body).toContain('await nextPaint();   // also before the first tile');
    expect(body).not.toContain('if (index) await nextPaint()');
    expect(body).toContain('await Promise.all(running);');
    // A batch no longer repaints the whole stage once per tile before the work begins.
    expect(body).not.toContain('Promise.all(batch.map(');
  });

  it('keeps single-tile generation unchanged: it marks itself busy unless the caller already did', () => {
    const body = fn('generateTile');
    expect(body).toContain('prepared = false');
    expect(body).toContain('if (!prepared && runtime.busy.has(id)) return null;');
    expect(body).toContain("if (!prepared) {\n    setBusy(id, true, '准备中');");
    // A prepared tile that cannot run must give its busy mark back.
    expect(body).toContain('if (prepared) { setBusy(id, false); render(); }');
    expect(main).toContain('await generateTile(key, { custom })');
  });
});

describe('custom layering', () => {
  it('includes only required layers and optional layers with prompts', () => {
    const plan = layeringPlan('default', { ...DEFAULT_LAYER_PROMPTS, other2: '旗帜' });
    expect(plan.map(item => item.layer)).toEqual(['surface', 'object', 'other2']);
    expect(plan[2].prompt).toBe('旗帜');
  });

  it('requests all preset layers together in bottom-to-top order', () => {
    const plan = layeringPlan('outdoor', DEFAULT_LAYER_PROMPTS);
    expect(plan).toHaveLength(4);
    expect(plan.map(item => item.layer)).toEqual(DERIVED_LAYERS);
    expect(plan[0].label).toBe(PRESET_LAYERS.outdoor[0]);
    expect(layerGenerationPrompt(plan)).toContain('4. 前景与遮挡物');
    expect(layerGenerationPrompt(plan)).toContain('分别返回 4 张独立图片');
  });

  it('requires the first two custom rows and preserves the destination of optional rows', () => {
    expect(layeringPlan('custom', DEFAULT_LAYER_PROMPTS, ['a', '', '', 'd'])).toEqual([]);
    expect(layeringPlan('custom', DEFAULT_LAYER_PROMPTS, ['a', 'b', '  ', 'd']).map(item => item.layer))
      .toEqual(['surface', 'object', 'other2']);
    expect(layeringPlan('custom', DEFAULT_LAYER_PROMPTS, ['a', 'b', 'c', 'd'])).toHaveLength(4);
  });

  it('lets each result go to a chosen layer or be skipped, and applies only on confirm', () => {
    expect(html).toContain('应用并返回地图扩展');
    expect(fn('renderLayeringResults')).toContain('跳过此图');
    expect(fn('renderLayeringResults')).toContain('（替换已有图片）');
    expect(fn('applyLayering')).toContain('setLayerImage(item.destination, layering.key, item.entry)');
    expect(fn('runLayering')).not.toContain('setLayerImage');
    expect(main).toContain("$('layeringDialog').addEventListener('close', () => { layering.controller?.abort(); discardLayeringResults(); });");
  });
});

describe('several images in one task', () => {
  it('keeps every image of the task, each with its own cleanup entry', () => {
    const gen = readFileSync(resolve(process.cwd(), 'src', 'map-stitch/generation.js'), 'utf8');
    expect(gen).toContain('const items = task.result?.image_items || [];');
    expect(gen).toContain('fileId ? resultEntry(taskId, fileId) : null');
    expect(gen).toMatch(/export async function fetchResults\(/);
    expect(gen).toMatch(/export function releaseResult\(generated\) \{\s*for \(const image of generated\?\.images/);
  });
});

describe('feather clicks stay responsive', () => {
  const project = src('map-stitch/project.js');

  it('applies feathering in place in both display modes without regenerating previews', () => {
    expect(fn('stageImageAttribute')).toContain('src="${entry.url}"');
    expect(fn('updateFeatherMasks')).toContain('image.style.maskImage = mask');
    expect(fn('renderFeatherChange')).toContain('updateFeatherMasks(stageInfo())');
    expect(fn('render')).toContain('updateFeatherMasks(info)');
    expect(fn('renderFeatherChange')).not.toMatch(/\b(?:render|updateStagePreview)\(/);
    expect(src('map-stitch/stage-preview.js')).not.toContain('feather');
    expect(src('pages/map-stitch/page.css')).toContain('mask-composite:intersect');
  });

  it('does not regenerate stage previews on viewport changes', () => {
    expect(fn('applyTransform')).not.toMatch(/\b(?:render|updateStagePreview|setTimeout)\(/);
    expect(fn('render')).toContain('updateStagePreview(');
  });

  it('only rewrite the small settings record for changes that touch no image', () => {
    expect(fn('nudgeFeather')).toContain('renderFeatherChange(');
    expect(fn('renderFeatherChange')).toContain('markSettingsDirty()');
    expect(fn('nudgeFeather')).not.toMatch(/markDirty\(\)/);
    expect(main).toContain("case 'set-layer': state.activeLayer = target.dataset.msLayer; render(); markSettingsDirty(); break;");
    const autosave = main.slice(main.indexOf('async function autosave()'), main.indexOf('async function autosave()') + 1100);
    expect(autosave).toContain('if (runtime.imagesDirty) {');
    expect(autosave).toContain('cache.writeSettings(lightSettings(cacheSettingsSource()))');
    // Anything that changes an image still goes through markDirty and repacks the archive.
    expect(fn('markDirty')).toContain('runtime.imagesDirty = true');
    expect(fn('markSettingsDirty')).not.toContain('imagesDirty = true');
    // Restoring merges the light record over the archive.
    expect(main).toContain('mergeLightSettings(await unpackProject(blob), settings)');
    expect(project).toContain("store.delete(SETTINGS); return store.put(blob, CURRENT)");
  });
});


describe('light settings record', () => {
  it('is cleaned like a state file when merged over a restored project', async () => {
    const { lightSettings, mergeLightSettings } = await import('../src/map-stitch/project.js');
    const base = { source: 'S', tiles: { a: 1 }, tileImages: { a: 'I' }, layerImages: {}, feathers: {}, zoom: 1, perspective: 'topdown' };
    const merged = mergeLightSettings(base, {
      tileFeathers: { a: { top: 0, right: 0, bottom: 0, left: 17 } }, zoom: 99, selectedKey: 3, activeLayer: 'nope', expandSplit: 5,
    });
    // Images are untouched; values are clamped / snapped / defaulted exactly like unpackProject does.
    expect([merged.source, merged.tiles, merged.tileImages]).toEqual(['S', { a: 1 }, { a: 'I' }]);
    expect(merged.feathers.a.left).toBe(15);
    expect(merged.zoom).toBe(8);
    expect(merged.activeLayer).toBe('overall');
    expect(merged.selectedKey).toBe('0,0');
    expect(merged.expandSplit).toBe(4);
    expect(mergeLightSettings(base, null)).toBe(base);
    const light = lightSettings({ feathers: { a: { top: 5 } }, zoom: 2, pan: { x: 1, y: 2 } });
    expect(light.tileFeathers.a.top).toBe(5);
    expect(JSON.stringify(light).length).toBeLessThan(2000);
  });
});
