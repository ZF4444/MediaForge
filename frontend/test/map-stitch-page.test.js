import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CENTER_KEY, CENTER_TILE, applyFeatherToPixels, boundsOf, expansionTilesFrom, featherAlpha, isOutwardExpansionTile, keyOf, nearestRatio,
  labelForTile, normalizeFeather, rankExpansionTiles, splitSegments, templateLayers, tileKey, toneForTile,
} from '../src/map-stitch/geometry.js';
import { bytesToText, createZip, crc32, readZip } from '../src/map-stitch/zip.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');

describe('map stitch page wiring', () => {
  it('is registered as a sidebar tool, module page and permission entry', () => {
    const shell = src('pages/index/index.html');
    const entry = src('index/main.js');
    const config = readFileSync(resolve(process.cwd(), 'vite.config.js'), 'utf8');
    expect(shell).toMatch(/id="local-nav-group"[\s\S]*data-page-id="map-stitch"/);
    expect(shell).toContain('id="frame-map-stitch" data-src="/static/map-stitch.html"');
    expect(entry).toMatch(/PAGE_IDS = \[[^\]]*'map-stitch'/);
    expect(entry).toMatch(/LOCAL_PAGE_IDS = \[[^\]]*'map-stitch'/);
    expect(config).toContain("page: 'map-stitch'");
    expect(config).toMatch(/modulePages = new Set\([\s\S]*'map-stitch'/);
  });

  it('keeps the page free of inline styles, inline handlers and legacy vendor scripts', () => {
    const html = src('pages/map-stitch/index.html');
    expect(html).toContain('../../map-stitch/main.js');
    expect(html).toContain('./page.css');
    expect(html).not.toMatch(/<style\b|\sonclick=|\sonchange=|\soninput=|\sstyle=|\/static\/vendor/i);
  });

  it('submits through the shared canvas image task queue at 4K with the ratio of the chosen frame', () => {
    const generation = src('map-stitch/generation.js');
    expect(generation).toContain("'/api/map-stitch/image-tasks'");
    expect(generation).toContain("getAiResources('map_stitch')");
    expect(generation).toContain('/api/canvas-image-tasks/${encodeURIComponent(taskId)}');
    expect(generation).toContain("DEFAULT_RESOLUTION = '4k'");
    expect(generation).toContain('run_settings: runSettingsFor(ratio, resolution)');
    // The page never talks to a provider directly or holds an API key.
    expect(generation).not.toMatch(/api[_-]?key|\/api\/online-image|chat\/completions/i);
  });
});

describe('map stitch geometry', () => {
  it('keys tiles stably and normalises negative zero', () => {
    expect(tileKey(0, -0)).toBe('0,0');
    expect(tileKey(0.85, -0.85)).toBe('0.85,-0.85');
    expect(tileKey(0.30000000004, 1)).toBe('0.3,1');
  });

  it('adds one outward tile per side from the centre with the requested overlap', () => {
    const tiles = expansionTilesFrom(CENTER_TILE, 4, 0.15, 0.15);
    expect(tiles.map(keyOf).sort()).toEqual(['-0.85,0', '0,-0.85', '0,0.85', '0.85,0']);
  });

  it('splits a side into overlapping segments that span the origin exactly', () => {
    const segments = splitSegments(0, 1, 2, 0.5);
    expect(segments).toHaveLength(2);
    expect(segments[0].start).toBe(0);
    expect(segments[1].start + segments[1].size).toBeCloseTo(1, 10);
    expect(segments[0].start + segments[0].size).toBeGreaterThan(segments[1].start);
  });

  it('only expands away from the centre', () => {
    const origin = { x: 0.85, y: 0, w: 1, h: 1 };
    expect(isOutwardExpansionTile(origin, { x: 1.7, y: 0, w: 1, h: 1 })).toBe(true);
    expect(isOutwardExpansionTile(origin, { x: 0, y: 0, w: 1, h: 1 })).toBe(false);
    expect(isOutwardExpansionTile(CENTER_TILE, { x: -0.85, y: 0, w: 1, h: 1 })).toBe(true);
  });

  it('builds a template from finished neighbours that overlap the target', () => {
    const stage = { minX: -0.85, minY: 0, unitW: 800, unitH: 480 };
    const tiles = { [CENTER_KEY]: CENTER_TILE, '0.85,0': { x: 0.85, y: 0, w: 1, h: 1 }, '1.7,0': { x: 1.7, y: 0, w: 1, h: 1 }, '-0.85,0': { x: -0.85, y: 0, w: 1, h: 1 } };
    const finished = new Set([CENTER_KEY, '1.7,0']);
    const layers = templateLayers(tiles['0.85,0'], '0.85,0', tiles, key => finished.has(key), stage);
    expect(layers.map(layer => layer.key).sort()).toEqual(['0,0', '1.7,0']);
    // The centre tile sits 0.85 units to the left, so its offset is -680px.
    expect(layers.find(layer => layer.key === '0,0').offsetX).toBe(-680);
  });

  it('computes export bounds in pixels', () => {
    const bounds = boundsOf([CENTER_TILE, { x: 0.85, y: 0, w: 1, h: 1 }], 800, 480);
    expect([bounds.width, bounds.height]).toEqual([1480, 480]);
  });

  it('ramps feather alpha from 0 at the edge to 1 at the configured width', () => {
    expect(featherAlpha(0, 0)).toBe(1);
    expect(featherAlpha(0, 10)).toBe(0);
    expect(featherAlpha(10, 10)).toBe(1);
    expect(featherAlpha(7.5, 10)).toBeCloseTo(0.5, 5);
  });

  it('feathers only the requested edge', () => {
    const width = 20;
    const height = 4;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    applyFeatherToPixels(data, width, height, normalizeFeather({ left: 50 }));
    const alphaAt = x => data[(1 * width + x) * 4 + 3];
    // Feather N erases everything closer than N-5% to the edge and ramps up over the next 5%.
    expect(alphaAt(0)).toBe(0);
    expect(alphaAt(8)).toBe(0); // 42% from the left edge
    expect(alphaAt(9)).toBeGreaterThan(0); // 47%: inside the ramp
    expect(alphaAt(9)).toBeLessThan(255);
    expect(alphaAt(10)).toBe(255); // 53%: past the feather width
    expect(alphaAt(width - 1)).toBe(255);
  });

  it('snaps feather values to the 5% step and clamps them to 50%', () => {
    expect(normalizeFeather({ top: 12, right: 99, bottom: -3, left: 'x' })).toEqual({ top: 10, right: 50, bottom: 0, left: 0 });
  });

  it('maps tile sizes to the nearest standard ratio', () => {
    expect(nearestRatio(1920, 1080)).toBe('16:9');
    expect(nearestRatio(1000, 1000)).toBe('1:1');
  });
});

describe('automatic expansion', () => {
  it('dispatches the four sides before the four corners and outer arms', () => {
    const tiles = { [CENTER_KEY]: CENTER_TILE };
    const finished = new Set([CENTER_KEY]);
    const expand = key => {
      for (const tile of expansionTilesFrom(tiles[key], 4, 0.15, 0.15)) {
        if (isOutwardExpansionTile(tiles[key], tile)) tiles[keyOf(tile)] ||= tile;
      }
    };
    const rank = () => rankExpansionTiles(tiles, key => finished.has(key), () => true);
    expand(CENTER_KEY);
    const first = rank();
    expect(first).toEqual(['0,-0.85', '-0.85,0', '0.85,0', '0,0.85']);
    // Finishing in reverse order must not change selection for the next round.
    for (const key of [...first].reverse()) {
      finished.add(key);
      expand(key);
    }
    expect(rank().slice(0, 4)).toEqual(['-0.85,-0.85', '0.85,-0.85', '-0.85,0.85', '0.85,0.85']);
  });

  it('finishes every active tile after stop without starting another round', async () => {
    const runtime = { auto: { running: false }, controller: { signal: { aborted: false } } };
    const state = { source: {}, tileImages: {} };
    const gates = new Map();
    const shown = [];
    const busyLog = [];
    const renders = { count: 0 };
    const element = { style: {}, classList: { add() {}, remove() {} } };
    const source = src('map-stitch/main.js');
    const body = source.slice(source.indexOf('async function autoExpand()'), source.indexOf('function stopGeneration()'));
    const { autoExpand, stopAutoExpand } = Function('deps', `
      const { state, runtime, gates, shown, element, busyLog, renders, CENTER_KEY } = deps;
      const readCount = () => 8, concurrency = () => 4, $ = () => element;
      const expandFrom = () => 0, allTiles = () => ({}), hasOverall = () => false, isBusy = () => false;
      const rankExpansionTiles = (tiles, hasImage, canGenerate) => Array.from({ length: 8 }, (_, i) => i).filter(canGenerate);
      const updateTaskInfo = () => {}, render = () => { renders.count++; }, toast = () => {}, markDirty = () => {};
      const setBusy = (id, on) => busyLog.push([id, on]);
      const nextPaint = () => new Promise(resolve => setTimeout(resolve, 5));
      const generateTile = async key => {
        await new Promise(resolve => gates.set(key, resolve));
        shown.push(key);
        return true;
      };
      ${body}
      return { autoExpand, stopAutoExpand };
    `)({ state, runtime, gates, shown, element, busyLog, renders, CENTER_KEY });
    const run = autoExpand();
    // The running state is painted first; the first round starts right after.
    expect(runtime.auto).toMatchObject({ running: true, stop: false });
    expect(gates.size).toBe(0);
    // Wait for the opening paint, then the round is marked busy and repainted once.
    await new Promise(resolve => setTimeout(resolve, 8));
    // No tile has started before that paint.
    expect(busyLog).toEqual([0, 1, 2, 3].map(key => [`overall:${key}`, true]));
    expect(renders.count).toBe(1);
    expect(gates.size).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect([...gates.keys()]).toEqual([0, 1, 2, 3]);
    stopAutoExpand();
    expect(runtime.auto).toMatchObject({ running: true, stop: true });
    for (const resolve of gates.values()) resolve();
    await run;
    expect(shown).toEqual([0, 1, 2, 3]);
    expect([...gates.keys()]).toEqual([0, 1, 2, 3]);
    expect(runtime.auto.running).toBe(false);
  });
});

describe('map stitch zip', () => {
  it('matches the standard CRC-32 check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('round-trips binary and UTF-8 entries', async () => {
    const binary = new Uint8Array([0, 1, 2, 250, 251, 252]);
    const zip = await createZip([{ name: 'images/a.png', data: binary }, { name: '项目.json', data: '{"版本":2}' }]);
    const files = await readZip(zip);
    expect([...files.get('images/a.png')]).toEqual([...binary]);
    expect(bytesToText(files.get('项目.json'))).toBe('{"版本":2}');
  });

  it('rejects data that is not a ZIP archive', async () => {
    await expect(readZip(new Blob(['not a zip']))).rejects.toThrow('不是有效的 ZIP 文件');
  });
});

describe('map stitch layout follows the reference page', () => {
  const html = src('pages/map-stitch/index.html');
  const css = src('pages/map-stitch/page.css');
  const main = src('map-stitch/main.js');

  it('is a full-area canvas with a top bar, a right-hand button column and bottom-left tools', () => {
    for (const marker of ['class="ms-topbar"', 'id="viewport"', 'class="ms-float-actions"', 'class="ms-left-tools"', 'id="memoryCard"', 'id="genStatus"']) {
      expect(html).toContain(marker);
    }
    // No persistent control sidebar: the old page had one.
    expect(html).not.toContain('class="ms-side"');
    expect(html).not.toContain('class="ms-workspace"');
  });

  it('puts the reference controls where the reference page has them', () => {
    const top = html.slice(html.indexOf('class="ms-topbar"'), html.indexOf('id="viewport"'));
    for (const id of ['hOverlap', 'vOverlap', 'importLabel']) expect(top).toContain(id);
    for (const action of ['fit', 'export-png', 'export-layers', 'export-psd']) expect(top).toContain(`data-ms-action="${action}"`);
    const side = html.slice(html.indexOf('class="ms-float-actions"'), html.indexOf('class="ms-left-tools"'));
    for (const action of ['auto-expand', 'pick-project', 'open-cache', 'save-project']) {
      expect(side).toContain(`data-ms-action="${action}"`);
    }
    for (const id of ['layerTabs', 'modelSelect', 'perspectiveSelect', 'batchSelect']) expect(side).toContain(`id="${id}"`);
    const batch = html.slice(html.indexOf('id="batchSelect"'), html.indexOf('</select>', html.indexOf('id="batchSelect"')));
    expect([...batch.matchAll(/<option value="(\d+)"/g)].map(m => m[1])).toEqual(['4', '8']);
    expect(batch).toContain('<option value="4" selected>');
    expect(main).toContain('batch: 4,');
    const left = html.slice(html.indexOf('class="ms-left-tools"'), html.indexOf('id="memoryCard"'));
    for (const action of ['toggle-borders', 'open-help']) expect(left).toContain(`data-ms-action="${action}"`);
  });

  it('has no region drawing (collision / occlusion / walkable areas)', () => {
    expect(html).not.toMatch(/regionDialog|regionsBtn|toggle-regions|区域绘制|碰撞|遮挡区域/);
    expect(main).not.toMatch(/regionEditor|tile-regions|state\.regions|hideRegions|region-editor/);
    expect(existsSync(resolve(process.cwd(), 'src/map-stitch/region-editor.js'))).toBe(false);
  });

  it('has no manual generate entry or dialog', () => {
    expect(html).not.toMatch(/手动生成|manualDialog|open-manual/);
    expect(main).not.toMatch(/manualDialog|runManualGenerate|open-manual|state\.extraPrompt|state\.basePrompt/);
  });

  it('has no 附加导入 and no right-hand 隐藏卡片 button; the eye button still hides the cards', () => {
    const side = html.slice(html.indexOf('class="ms-float-actions"'), html.indexOf('class="ms-left-tools"'));
    expect(side).not.toMatch(/pick-append|toggle-cards|附加导入|隐藏卡片/);
    expect(html).not.toContain('appendInput');
    expect(main).not.toMatch(/appendProject|pick-append|cardsBtn|cardsLabel/);
    expect(html).toMatch(/id="eyeBtn"[^>]*data-ms-action="toggle-cards"/);
  });

  it('has no pan mode, and the eye button hides every tile card as on the original page', () => {
    const left = html.slice(html.indexOf('class="ms-left-tools"'), html.indexOf('id="memoryCard"'));
    expect(left).not.toContain('toggle-pan');
    expect(main).not.toMatch(/panMode|toggle-pan/);
    expect(left).toMatch(/id="eyeBtn"[^>]*data-ms-action="toggle-cards"/);
    expect(main).toContain("const eyeText = state.hideCards ? '显示全部卡片' : '隐藏全部卡片'");
    expect(main).toContain("case 'toggle-cards': state.hideCards = !state.hideCards; render(); break;");
    expect(main).toMatch(/if \(!state\.hideCards\)/);
  });

  it('has no settings dialog and none of the features that were ruled out', () => {
    expect(html).not.toMatch(/去水印|Godot|Unity|回到\s*1\.0/);
    expect(main).not.toMatch(/removeGeminiWatermark|downloadGodot|downloadUnity/);
  });

  it('imports with the four neighbours already in place', () => {
    const body = main.slice(main.indexOf('async function setSource'), main.indexOf('async function importSource'));
    expect(body).toMatch(/expandFrom\(CENTER_KEY\)/);
  });

  it('keeps cards and labels the same size at any zoom', () => {
    expect(css).toMatch(/\.ms-tile-actions[\s\S]*scale\(calc\(1 \/ var\(--ms-zoom/);
    expect(css).toMatch(/\.ms-tile-label,\s*\.ms-tile-actions[\s\S]*scale\(calc\(1 \/ var\(--ms-zoom/);
  });

  it('uses the four direction colours of the reference page, bound to the right side', () => {
    const tone = { top: '#c2410c', right: '#1d70a2', bottom: '#6f7d1f', left: '#8c3f7a' };
    for (const [side, color] of Object.entries(tone)) {
      expect(css).toContain(`--tone-${side}:${color};`);
      // The tile class for that side must actually use its variable.
      expect(css).toMatch(new RegExp(`\\.ms-tile\\.tone-${side}\\s*\\{[^}]*var\\(--tone-${side}\\)`));
    }
    expect(css).toContain('--tone-center:#23704a;');
  });

  it('floating panels are opaque so tile text cannot show through', () => {
    expect(css).toMatch(/--ms-float:\s*var\(--soft\)/);
    for (const rule of ['.ms-panel', '.ms-side-btn', '.ms-tile-actions', '.ms-tile-label']) {
      const block = css.slice(css.indexOf(rule + ' {') >= 0 ? css.indexOf(rule + ' {') : css.indexOf(rule));
      expect(block.slice(0, 500)).toContain('var(--ms-float)');
    }
  });

  it('uses the page text colour for text, not the brand-blue accent', () => {
    expect(css).toMatch(/--ms-ink:\s*var\(--text/);
    expect(css).not.toMatch(/[^-]color:\s*var\(--accent\)/);
  });

  it('left click raises a feather side and right click lowers it', () => {
    expect(main).toMatch(/stageEl\.addEventListener\('click'[\s\S]*FEATHER_STEP/);
    expect(main).toMatch(/stageEl\.addEventListener\('contextmenu'[\s\S]*-FEATHER_STEP/);
  });

  it('gives the centre image the same two-step card as the other tiles', () => {
    expect(main).not.toContain('sourceToolsHtml');
    expect(main).toContain("overlay = selected ? actionsHtml(key) : labelHtml(key, tile);");
    expect(main).toContain("${center ? '主图' : escapeHtml(labelForTile(tile))}");
    expect(main).toContain("const rows = state.activeLayer === 'overall' && center ? centerRows");
    const centerRows = main.split('const centerRows = [')[1].split('];')[0];
    expect(centerRows).toContain("btn('pick-source', '上传'");
    expect(centerRows).toContain("btn('download-source', '下载'");
    expect(centerRows).toContain("btn('open-generate', 'AI生成'");
    expect(main).toContain('downloadBlob(source.blob, source.name)');
    // The centre image can be feathered too (it may be raised above its neighbours).
    expect(main).toContain("done && state.activeLayer === 'overall' ? featherControls(key)");
  });

  it('stacks tiles by the user-adjustable order, not by a fixed rule for the centre image', () => {
    // The centre no longer sits above everything: z-index is written per tile from the stacking order.
    expect(css).not.toMatch(/\.ms-tile\.is-center\s*\{\s*z-index/);
    expect(css).not.toMatch(/\.ms-tile\.is-selected\s*\{\s*z-index/);
    expect(main).toContain('z-index:${z}');
  });
});

describe('tile colour and name', () => {
  it('colours the four neighbours and follows the larger axis on the diagonals', () => {
    const at = (x, y) => toneForTile({ x, y, w: 1, h: 1 });
    expect(at(0, -0.85)).toBe('top');
    expect(at(0.85, 0)).toBe('right');
    expect(at(0, 0.85)).toBe('bottom');
    expect(at(-0.85, 0)).toBe('left');
    expect(at(0.85, -0.85)).toBe('right'); // equal axes: x wins
    expect(at(0.5, 1.7)).toBe('bottom');
    expect(at(-1.7, 0.5)).toBe('left');
  });

  it('names the four neighbours by side and every other tile by offset', () => {
    const name = (x, y) => labelForTile({ x, y, w: 1, h: 1 });
    expect(name(0, -0.85)).toBe('上方');
    expect(name(0.85, 0)).toBe('右侧');
    expect(name(0, 0.85)).toBe('下方');
    expect(name(-0.85, 0)).toBe('左侧');
    expect(name(0.85, -0.85)).toBe('右0.85 上0.85');
    expect(name(1.7, 0.85)).toBe('右1.70 下0.85');
  });
});

describe('selected tile card positioning', () => {
  it('keeps the card inside the viewport during zoom and hides it when the tile leaves', () => {
    const main = src('map-stitch/main.js');
    const body = main.slice(main.indexOf('function positionSelectedCard()'), main.indexOf('\nconst layersBusy'));
    let tile = { left: 250, right: 850, top: -300, bottom: 300, width: 600, height: 600 };
    const card = {
      style: {},
      parentElement: { getBoundingClientRect: () => tile },
      getBoundingClientRect: () => ({ width: 200, height: 100 }),
    };
    const viewport = { left: 0, right: 500, top: 0, bottom: 400 };
    const position = Function('stageEl', 'viewportEl', 'sidebarEl', 'state', 'clamp', `${body}; return positionSelectedCard;`)(
      { querySelector: () => card }, { getBoundingClientRect: () => viewport },
      { getBoundingClientRect: () => ({ left: 420 }) }, { zoom: 2 }, (value, min, max) => Math.max(min, Math.min(max, value)),
    );
    position();
    expect(card.style).toEqual({ visibility: '', left: 'calc(50% + -119px)', top: 'calc(50% + 29px)' });
    tile = { ...tile, left: 425, right: 1025 };
    position();
    expect(card.style.visibility).toBe('hidden');
  });
});
