import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LAYOUT_COLORS, LAYOUT_MODES, MAX_ELEMENTS, drawLayout, elementRect, isUsableStroke, layoutPrompt, layoutSize, meaningOf, shapePath, strokePixels,
} from '../src/map-stitch/layout-model.js';
import { ASPECT_RATIOS, DEFAULT_RATIO, MAP_IMAGE_FORMATS, PERSPECTIVES, STANDARD_RATIOS, aspectOf, basePrompt, mapImageFormat, runSettingsFor } from '../src/map-stitch/generation.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');
const img = (w, h) => ({ naturalWidth: w, naturalHeight: h, src: 'blob:x' });

describe('Banana3 preset dimensions', () => {
  it.each([
    ['16:9', 5440, 3060, 10880, 6120],
    ['1:1', 4096, 4096, 8192, 8192],
    ['9:16', 3060, 5440, 6120, 10880],
    ['4:3', 4672, 3504, 9344, 7008],
    ['3:4', 3504, 4672, 7008, 9344],
  ])('matches both pixel dimensions for %s', (ratio, w4, h4, w8, h8) => {
    for (const [resolution, width, height] of [['4k', w4, h4], ['8k', w8, h8]]) {
      expect(MAP_IMAGE_FORMATS[resolution][ratio]).toEqual([width, height]);
      expect(mapImageFormat(width, height)).toEqual({ ratio, resolution, width, height });
      expect(mapImageFormat(width - 1, height)).toBeNull();
    }
  });

  it('rejects common UHD formats with the same aspect ratio', () => {
    expect(mapImageFormat(3840, 2160)).toBeNull();
    expect(mapImageFormat(7680, 4320)).toBeNull();
  });
});

describe('custom generate prompt', () => {
  it('is the description followed by the perspective, as on the original page', () => {
    expect(basePrompt({ perspective: 'topdown', details: '  秋色森林  ' })).toBe('秋色森林\n\n地图视角：正交俯视地图视角（top-down）。');
    expect(basePrompt({ perspective: 'isometric', details: 'x' })).toContain('45° 等距地图视角（isometric），正交投影');
    expect(basePrompt({ perspective: 'side', details: 'x' })).toContain('横版游戏的正交前视图（front elevation），镜头水平正对场景');
  });

  it('refuses an empty description', () => {
    expect(() => basePrompt({ perspective: 'topdown', details: '   ' })).toThrow('请填写地图描述');
  });

  it('appends the layout text after the perspective', () => {
    const text = basePrompt({ perspective: 'topdown', details: 'x', layoutText: 'LAYOUT' });
    expect(text.endsWith('\n\nLAYOUT')).toBe(true);
  });
});

describe('map frames', () => {
  it('offers the five frames of the original page with their sizes', () => {
    expect(ASPECT_RATIOS.map(item => [item.value, item.width, item.height])).toEqual([
      ['16:9', 1600, 900], ['1:1', 1024, 1024], ['9:16', 900, 1600], ['4:3', 1600, 1200], ['3:4', 1200, 1600],
    ]);
    expect(PERSPECTIVES.map(item => item.value)).toEqual(['topdown', 'isometric', 'side']);
  });

  it('asks the backend for 4K at the chosen ratio, falling back to 16:9 for anything unknown', () => {
    for (const { value } of ASPECT_RATIOS) expect(runSettingsFor(value)).toEqual({ resolution: '4k', ratio: value });
    expect(runSettingsFor('7:5')).toEqual({ resolution: '4k', ratio: DEFAULT_RATIO });
    expect(runSettingsFor(undefined).ratio).toBe('16:9');
    expect(runSettingsFor('3:4', '8k')).toEqual({ resolution: '8k', ratio: '3:4' });
    // Every offered ratio is one the models accept (all image models list these).
    for (const { value } of ASPECT_RATIOS) expect(STANDARD_RATIOS.has(value)).toBe(true);
    expect(aspectOf('nope').value).toBe('16:9');
  });
});

describe('layout shapes', () => {
  it('has the seven tools and five colours of the original page', () => {
    expect(LAYOUT_MODES.map(item => item.value)).toEqual(['brush', 'free-area', 'rectangle', 'circle', 'ellipse', 'polygon', 'element']);
    expect(LAYOUT_COLORS.map(item => [item.id, item.color, item.label])).toEqual([
      ['road', '#FFB000', '道路'], ['water', '#00B8FF', '河流'], ['greenery', '#00D66B', '植被'], ['building', '#FF416B', '建筑'], ['area', '#A463FF', '广场'],
    ]);
    expect(MAX_ELEMENTS).toBe(8);
  });

  it('builds rectangles, circles and ellipses and rejects zero-size ones', () => {
    expect(shapePath('rectangle', [{ x: 0, y: 0 }, { x: 10, y: 5 }])).toBe('M 0 0 H 10 V 5 H 0 Z');
    expect(shapePath('rectangle', [{ x: 0, y: 0 }, { x: 10, y: 0 }])).toBe('');
    expect(shapePath('circle', [{ x: 5, y: 5 }, { x: 8, y: 9 }])).toContain('A 5 5 0 1 0');
    expect(shapePath('ellipse', [{ x: 0, y: 0 }, { x: 10, y: 4 }])).toContain('A 5 2 0 1 0');
    expect(shapePath('ellipse', [{ x: 0, y: 0 }, { x: 0, y: 4 }])).toBe('');
  });

  it('needs three points that are not on one line for an area or polygon', () => {
    const line = [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }];
    const triangle = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 2, y: 3 }];
    for (const mode of ['free-area', 'polygon']) {
      expect(shapePath(mode, line)).toBe('');
      expect(shapePath(mode, triangle)).toBe('M 0 0 L 4 0 L 2 3 Z');
      expect(shapePath(mode, triangle.slice(0, 2))).toBe('');
    }
  });

  it('keeps brush strokes but drops shapes that enclose nothing', () => {
    expect(isUsableStroke({ mode: 'brush', points: [{ x: 0, y: 0 }] })).toBe(true);
    expect(isUsableStroke({ mode: 'rectangle', points: [{ x: 0, y: 0 }, { x: 0, y: 5 }] })).toBe(false);
    expect(isUsableStroke({ mode: 'polygon', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }] })).toBe(false);
  });

  it('measures brush width against the shorter canvas side, so it scales with the frame', () => {
    const stroke = { mode: 'brush', colorId: 'road', widthPercent: 10, points: [{ x: 0.5, y: 0.5 }] };
    expect(strokePixels(stroke, 1600, 900).lineWidth).toBe(90);
    expect(strokePixels(stroke, 900, 1600).lineWidth).toBe(90);
    expect(strokePixels(stroke, 1600, 900).points).toEqual([{ x: 800, y: 450 }]);
  });
});

describe('layout elements', () => {
  it('sizes by the image aspect ratio and the share of the canvas', () => {
    const rect = elementRect({ image: img(200, 100), center: { x: 0.5, y: 0.5 }, sizePercent: 50 }, 1000, 1000);
    expect(rect.width).toBe(500);
    expect(rect.height).toBe(250);
    expect([rect.x, rect.y]).toEqual([250, 375]);
  });

  it('stays inside the canvas however far it is dragged', () => {
    const element = { image: img(100, 100), center: { x: 5, y: -5 }, sizePercent: 20 };
    const rect = elementRect(element, 1000, 500);
    expect(rect.x + rect.width).toBeLessThanOrEqual(1000);
    expect(rect.y).toBeGreaterThanOrEqual(0);
  });

  it('is limited by the shorter side for very wide images', () => {
    const rect = elementRect({ image: img(1000, 100), center: { x: 0.5, y: 0.5 }, sizePercent: 100 }, 1000, 400);
    expect(rect.width).toBe(1000);
    expect(rect.height).toBe(100);
  });
});

describe('layout prompt', () => {
  const stroke = (colorId, mode = 'brush') => ({ mode, colorId, widthPercent: 4, points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }] });

  it('is empty without a layout', () => {
    expect(layoutPrompt(null, 1600, 900)).toBe('');
    expect(layoutPrompt({ strokes: [], labels: {}, elements: [] }, 1600, 900)).toBe('');
  });

  it('lists only the colours used, with the default or the user\'s meaning', () => {
    const text = layoutPrompt({ strokes: [stroke('road'), stroke('water')], labels: { road: '石板路' }, elements: [] }, 1600, 900);
    expect(text).toContain('橙色（#FFB000）代表石板路');
    expect(text).toContain('蓝色（#00B8FF）代表河流');
    expect(text).not.toContain('绿色');
    expect(text).toContain('成图中不要出现引导色线、标记或图例文字');
    expect(text.endsWith('按布局生成完整的第一张地图，透明区域也需要填满场景。保持所选视角、画幅比例和画风。')).toBe(true);
  });

  it('falls back to the default meaning for a blank rename', () => {
    expect(meaningOf({ road: '   ' }, 'road')).toBe('道路');
    expect(meaningOf({}, 'building')).toBe('建筑');
  });

  it('describes element positions as percentages of the canvas', () => {
    const element = { image: img(100, 100), center: { x: 0.5, y: 0.5 }, sizePercent: 50, name: 'a' };
    const text = layoutPrompt({ strokes: [], labels: {}, elements: [element] }, 1000, 1000);
    expect(text).toContain('1：左 25%，上 25%，宽 50%，高 50%');
    expect(text).not.toContain('布局图例');
  });

  it('counts strokes and elements together for the summary', () => {
    expect(layoutSize(null)).toBe(0);
    expect(layoutSize({ strokes: [1, 2], elements: [1] })).toBe(3);
  });
});

describe('drawing the reference image', () => {
  function recorder() {
    const calls = [];
    return new Proxy({ calls }, {
      get: (target, name) => (name === 'calls' ? calls : (...args) => { calls.push([name, ...args]); }),
      set: (target, name, value) => { calls.push(['set', name, value]); return true; },
    });
  }

  it('paints a single brush point as a circle and a longer one as a line', () => {
    const ctx = recorder();
    drawLayout(ctx, { strokes: [{ mode: 'brush', colorId: 'road', widthPercent: 10, points: [{ x: 0.5, y: 0.5 }] }], elements: [] }, 1000, 1000);
    expect(ctx.calls.some(call => call[0] === 'arc')).toBe(true);
    const line = recorder();
    drawLayout(line, { strokes: [{ mode: 'brush', colorId: 'road', widthPercent: 10, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }], elements: [] }, 1000, 1000);
    expect(line.calls.some(call => call[0] === 'stroke')).toBe(true);
    expect(line.calls.some(call => call[0] === 'set' && call[1] === 'lineWidth' && call[2] === 100)).toBe(true);
  });

  it('draws placed images at their computed position', () => {
    const ctx = recorder();
    const element = { image: img(100, 100), center: { x: 0.5, y: 0.5 }, sizePercent: 50 };
    drawLayout(ctx, { strokes: [], elements: [element] }, 1000, 1000);
    const draw = ctx.calls.find(call => call[0] === 'drawImage');
    expect(draw.slice(2)).toEqual([250, 250, 500, 500]);
  });
});

describe('page wiring for the custom generate dialog', () => {
  const html = src('pages/map-stitch/index.html');
  const css = src('pages/map-stitch/page.css');
  const main = src('map-stitch/main.js');

  it('has no guided generation left anywhere', () => {
    expect(html).not.toMatch(/新手|guided/);
    expect(main).not.toMatch(/guided|MAP_TYPES|ART_STYLES|新手/);
    expect(src('map-stitch/generation.js')).not.toMatch(/MAP_TYPES|ART_STYLES/);
  });

  it('has the fields of the original dialog', () => {
    for (const marker of ['自定义生成', '选择视角、画幅和分辨率，填写地图描述，也可规划布局。', '地图视角', 'id="resolutionSeg"', '地图描述（必填）', 'maxlength="6000"', 'rows="5"',
      '描述地图内容、画风、配色和细节要求', '道路与场景布局（选填）', '规划地图布局', '可手绘道路、河流和建筑区域，也可上传图片摆放。',
      '按所选模型计费。8K 需在该模型的参数设置中启用。', '使用这张地图', '重新选择', 'class="ms-dialog-close"']) {
      expect(html).toContain(marker);
    }
  });

  it('disables the run button while the description is empty', () => {
    expect(html).toMatch(/id="generateRunBtn"[^>]*disabled/);
    expect(main).toMatch(/generateRunBtn'\)\.disabled = generateState\.busy \|\| !details\.trim\(\)/);
  });

  it('has the layout editor controls of the original dialog', () => {
    for (const marker of ['规划首张地图布局', '上传元素', '撤销', '清空', '完成多边形', '取消多边形', '移除元素', '应用布局', '取消', '笔刷宽度', '元素大小', 'id="layoutSvg"']) {
      expect(html).toContain(marker);
    }
  });

  it('centres every dialog explicitly, because the global reset removes the browser default', () => {
    // Look at declarations only: a comment that mentions margin:auto must not satisfy this.
    const rule = css.match(/\.ms-dialog\s*\{([^}]*)\}/)[1].replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rule).toMatch(/(^|[;\s])margin:\s*auto\s*;/);
  });

  it('keeps the layout as structured data so it can be edited again', () => {
    expect(main).toContain('generateState.layout = layoutSize(layout) ? layout : null');
    expect(main).toMatch(/layoutEditor\.open\(generateState\.layout,/);
    // The layout is rendered to an image only at generation time.
    expect(main).toMatch(/function layoutReference\(\)[\s\S]*drawLayout\(ctx, generateState\.layout[\s\S]*canvasToBlob\(canvas\)/);
    expect(main).toContain('await uploadReference(await layoutReference(), \'layout.png\')');
  });

  it('inherits the main map format for tile and layer requests', () => {
    expect(main.match(/ratio: format.ratio, resolution: format.resolution/g)).toHaveLength(2);
    expect(main).not.toContain('nearestRatio');
    expect(main).toContain('decodeChecked(blob, `tile_${safeName(key)}.png`, format)');
    expect(main).toContain('model: currentModel(), prompt, references, ratio, resolution, signal: controller.signal');
  });

  it('keeps the layout editor the same size whichever drawing mode is active', () => {
    const rule = sel => (css.match(new RegExp(`${sel.replace(/[.#]/g, m => `\\${m}`)}\\s*\\{([^}]*)\\}`)) || [, ''])[1];
    // Fixed dialog size that nearly covers the window.
    expect(rule('.ms-dialog-layout')).toMatch(/width:\s*calc\(100vw - 48px\)/);
    expect(rule('.ms-dialog-layout')).toMatch(/height:\s*calc\(100vh - 48px\)/);
    // One tool row of fixed height that never wraps, so switching mode cannot change it.
    expect(rule('.ms-layout-tools')).toMatch(/flex-wrap:\s*nowrap/);
    expect(rule('.ms-layout-tools')).toMatch(/height:\s*44px/);
    // The canvas takes the remaining space.
    expect(rule('.ms-layout-stage')).toMatch(/flex:\s*1/);
  });

  it('puts each control label on the same line as its control', () => {
    for (const [label, control] of [['layoutMeaningLabel', 'layoutMeaning'], ['layoutSizeValue', 'layoutSize'], ['layoutWidthValue', 'layoutWidth']]) {
      // The label and its control share one inline wrapper (the wrapper may carry an id of its own).
      expect(html).toMatch(new RegExp(`<label(?: id="[^"]+")? class="ms-inline-field"><span id="${label}"[^>]*>[^<]*</span><input id="${control}"`));
    }
  });

  it('shows a thumbnail of the applied layout, drawn like the reference image the model receives', () => {
    expect(html).toMatch(/id="layoutThumbBtn"[^>]*data-ms-action="open-layout"/);
    expect(html).toContain('<canvas id="layoutThumb"');
    const body = main.slice(main.indexOf('function renderLayoutThumb'), main.indexOf('function openGenerate'));
    // Same drawing function as the reference image, on the editor's background.
    expect(body).toContain('drawLayout(ctx, layout, canvas.width, canvas.height)');
    expect(body).toContain("'#faf7f0'");
    // Hidden when there is no layout; refreshed on every form update (apply, clear, frame change).
    expect(body).toMatch(/classList\.toggle\('hidden', !layoutSize\(layout\)\)/);
    expect(main).toMatch(/function syncGenerateForm[\s\S]*renderLayoutThumb\(\)/);
    expect(main).toMatch(/case 'pick-ratio':[^\n]*syncGenerateForm\(\)/);
    // Fits a box without distorting the frame.
    expect(body).toContain('Math.min(THUMB_MAX_WIDTH / width, THUMB_MAX_HEIGHT / height)');
  });
});
