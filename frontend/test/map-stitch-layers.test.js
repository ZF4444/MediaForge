import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYER_PROMPTS, DERIVED_LAYERS, LAYERS, LAYER_LABELS, PRESET_LAYERS, layeringPlan, loadPromptSettings, savePromptSettings, stackLayerPrompt,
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

  it('generate one layer per request and never another layer', () => {
    const body = fn('generateLayer');
    expect(body.match(/trackedGenerate\(/g)).toHaveLength(1);
    expect(body).toContain('const prompt = String(prompts.layers[layer] || \'\').trim()');
    expect(body.slice(20)).not.toMatch(/generateLayer\(|ensure\(/);
    expect(body).toContain('setLayerImage(layer, key, entry)');
  });

  it('show upload, download, generate and unload for the current layer on a tile', () => {
    const body = fn('layerButtons');
    for (const action of ['tile-upload', 'tile-layer-download', 'tile-generate-layer', 'tile-layer-remove']) expect(body).toContain(`'${action}'`);
    expect(body).toContain('!prompt');
    expect(main).toMatch(/case 'tile-upload': pendingUpload = \{ key, layer: state\.activeLayer \}/);
  });

  it('stack every layer bottom to top when 叠加显示 is on', () => {
    expect(fn('renderLayerTabs')).toContain('data-ms-action="toggle-overlay"');
    expect(main).toMatch(/if \(state\.overlay\) \{[\s\S]*LAYERS\.map\(layer =>/);
    expect(main).toContain("case 'toggle-overlay': state.overlay = !state.overlay; render(); break;");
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

describe('custom layering', () => {
  it('plans one request per filled layer for the default method', () => {
    const plan = layeringPlan('default', { ...DEFAULT_LAYER_PROMPTS, other2: '旗帜' });
    expect(plan.map(item => item.suggested)).toEqual(['surface', 'object', 'other2']);
    expect(plan[2].prompt).toBe('旗帜');
  });

  it('plans four requests for a preset, bottom layer first, each asking for one layer', () => {
    const plan = layeringPlan('outdoor', DEFAULT_LAYER_PROMPTS);
    expect(plan).toHaveLength(4);
    expect(plan.map(item => item.suggested)).toEqual(DERIVED_LAYERS);
    expect(plan[0].label).toBe(PRESET_LAYERS.outdoor[0]);
    expect(plan[3].prompt).toContain('本次只返回第 4 层「前景与遮挡物');
    expect(stackLayerPrompt(PRESET_LAYERS.indoor, 0)).toContain('补齐被上层物件遮住的连续纹理');
  });

  it('needs all four custom rows', () => {
    expect(layeringPlan('custom', DEFAULT_LAYER_PROMPTS, ['a', 'b', '', 'd'])).toEqual([]);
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
