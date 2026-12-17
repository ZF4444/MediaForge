import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CENTER_KEY, canMoveInStack, featherSidesWithBackdrop, moveInStack, normalizeStackOrder, orderedKeys, templateLayers, tileKey,
} from '../src/map-stitch/geometry.js';
import { lightSettings, mergeLightSettings } from '../src/map-stitch/project.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');
const main = src('map-stitch/main.js');
const html = src('pages/map-stitch/index.html');
const css = src('pages/map-stitch/page.css');
const fn = name => {
  const start = main.indexOf(`function ${name}(`);
  const rest = main.slice(start + 1);
  return main.slice(start, start + 1 + rest.search(/\n(?:async function|function|const|let|\$\(|\/\/ -{10})/));
};

describe('stacking order', () => {
  it('preserves saved stacking and puts new tiles below in reverse creation order', () => {
    expect(normalizeStackOrder(undefined, ['0,0', 'a', 'b'])).toEqual(['b', 'a', '0,0']);
    expect(normalizeStackOrder(['b', 'ghost', 'a', 'b'], ['0,0', 'a', 'b', 'c'])).toEqual(['c', '0,0', 'b', 'a']);
    expect(normalizeStackOrder([1, null, 'a'], ['0,0', 'a'])).toEqual(['0,0', 'a']);
  });

  it('moves a tile one step among the tiles that count and leaves the others in place', () => {
    const has = key => key !== 'empty';
    const order = ['a', 'empty', 'b', 'c'];
    expect(moveInStack(order, has, 'a', 'up')).toEqual(['b', 'empty', 'a', 'c']);
    expect(moveInStack(order, has, 'c', 'down')).toEqual(['a', 'empty', 'c', 'b']);
    // Top, bottom, and a tile that does not count: nothing moves, the same array comes back.
    expect(moveInStack(order, has, 'c', 'up')).toBe(order);
    expect(moveInStack(order, has, 'a', 'down')).toBe(order);
    expect(moveInStack(order, has, 'empty', 'up')).toBe(order);
    expect(canMoveInStack(order, has, 'a', 'up')).toBe(true);
    expect(canMoveInStack(order, has, 'c', 'up')).toBe(false);
  });

  it('lists only the tiles that have an image', () => {
    expect(orderedKeys(['a', 'b', 'c'], key => key !== 'b')).toEqual(['a', 'c']);
  });

  it('decides which neighbour is on top in the template sent to the model', () => {
    const tiles = { [CENTER_KEY]: { x: 0, y: 0, w: 1, h: 1 }, [tileKey(0.85, 0)]: { x: 0.85, y: 0, w: 1, h: 1 }, [tileKey(0, 0.85)]: { x: 0, y: 0.85, w: 1, h: 1 } };
    const stage = { minX: 0, minY: 0, unitW: 100, unitH: 100 };
    const target = { x: 0.85, y: 0.85, w: 1, h: 1 };
    const has = () => true;
    const keys = layers => layers.map(layer => layer.key);
    // Drawn in the given order: the last one is on top where they overlap.
    expect(keys(templateLayers(target, 'x', tiles, has, stage, [CENTER_KEY, '0.85,0', '0,0.85']))).toEqual([CENTER_KEY, '0.85,0', '0,0.85']);
    expect(keys(templateLayers(target, 'x', tiles, has, stage, ['0,0.85', '0.85,0', CENTER_KEY]))).toEqual(['0,0.85', '0.85,0', CENTER_KEY]);
    // Without an order the old insertion order is kept.
    expect(keys(templateLayers(target, 'x', tiles, has, stage))).toEqual(Object.keys(tiles));
  });
});

describe('stacking order in the page', () => {
  it('is the one source for the canvas, every export, the 叠加显示 preview and the template', () => {
    expect(fn('stackKeys')).toContain('normalizeStackOrder(state.stackOrder, keys)');
    expect(fn('exportTiles')).toContain('stackedTiles(layer)');
    for (const name of ['exportPng', 'exportLayersZip', 'exportPsd']) expect(fn(name)).toContain('exportTiles(');
    expect(fn('overlayHtml')).toContain('stackedTiles()');
    expect(main).toContain('templateLayers(tile, key, allTiles(), hasOverall, info, stackKeys())');
    // No export or the canvas walks the tiles in creation order any more.
    for (const name of ['exportTiles', 'exportPng', 'exportLayersZip', 'exportPsd']) expect(fn(name)).not.toMatch(/Object\.entries\(allTiles\(\)\)\)\s*\{|of Object\.entries\(allTiles\(\)\)/);
    expect(main).toContain('const entries = stackedTiles();');
  });

  it('puts tiles with an image above empty frames; selecting a tile never changes its level', () => {
    expect(main).toContain('const z = (stackIndex[key] ?? 0) + (entry || layered ? entries.length : 0);');
    expect(main).not.toMatch(/selected \? entries\.length/);
    expect(main).not.toContain('(a === state.selectedKey) - (b === state.selectedKey)');
  });

  it('keeps every card, label and level number in one layer above all tiles', () => {
    // The tile frame carries only the image; the card sits in a slot of the card layer.
    expect(main).toContain('<div class="ms-tile-clip">${image}</div></div>`);');
    expect(main).toContain('parts.push(`<div class="ms-cards">${cards.join(\'\')}</div>`);');
    expect(css).toMatch(/\.ms-cards \{[^}]*z-index:100000[^}]*pointer-events:none/);
    expect(css).toMatch(/\.ms-card-slot \{[^}]*pointer-events:none/);
    expect(css).toContain('.ms-card-slot > * { pointer-events:auto; }');
    // A click on a card or label belongs to the tile of its slot.
    expect(fn('tileKeyAt')).toContain("el.closest?.('[data-ms-slot]')");
    expect(main).toContain('const key = tileKeyAt(event.clientX, event.clientY);');
  });

  it('moves with two buttons on a card, only for tiles that have an image in the current layer', () => {
    expect(fn('stackButtons')).toContain('图层往上：覆盖相邻图片');
    expect(fn('stackButtons')).toContain('图层往下：置于相邻图片下方');
    expect(fn('stackButtons')).toContain('canMoveTile(key, direction) ? \'\' : \'disabled\'');
    expect(main).toContain("if (inLayer && !state.overlay) rows.push(stackButtons(key));");
    expect(main).toContain("case 'tile-stack-up': moveTile(key, 'up'); break;");
    // A move changes no image, so only the small settings record is rewritten.
    expect(fn('moveTile')).toContain('markSettingsDirty()');
    expect(fn('moveTile')).not.toMatch(/markDirty\(\)/);
  });

  it('is saved in the state file and in the light cache record', () => {
    const light = lightSettings({ feathers: {}, stackOrder: ['a', 'b'] });
    expect(light.tileStackOrder).toEqual(['a', 'b']);
    const merged = mergeLightSettings({ source: 'S' }, { tileStackOrder: ['b', 7, 'a'] });
    expect(merged.stackOrder).toEqual(['b', 'a']);
    expect(mergeLightSettings({ source: 'S' }, {}).stackOrder).toEqual([]);
    expect(src('map-stitch/project.js')).toContain('tileStackOrder: state.stackOrder');
    expect(main).toContain('stackOrder: data.stackOrder');
  });
});

describe('层级显示', () => {
  it('is a bottom-left button that swaps the cards for one big number per tile', () => {
    const left = html.slice(html.indexOf('class="ms-left-tools"'), html.indexOf('id="memoryCard"'));
    expect(left).toMatch(/id="levelsBtn"[^>]*data-ms-action="toggle-levels"/);
    expect(main).toContain("case 'toggle-levels': state.showLevels = !state.showLevels; render(); break;");
    expect(main).toMatch(/if \(state\.showLevels\) \{[\s\S]*ms-level-badge[\s\S]*\} else if \(!state\.hideCards\)/);
    expect(fn('levelOf')).toContain('stackKeys().filter(hasAnyLayer)');
    expect(css).toMatch(/\.ms-level-badge \{[^}]*pointer-events:none/);
    expect(css).toMatch(/\.ms-level-badge \{[^}]*font-size:84px/);
  });
});

describe('feathering needs something underneath', () => {
  const T = {
    '0,0': { x: 0, y: 0, w: 1, h: 1 }, R: { x: 0.85, y: 0, w: 1, h: 1 }, D: { x: 0, y: 0.85, w: 1, h: 1 }, RD: { x: 0.85, y: 0.85, w: 1, h: 1 },
  };
  const all = () => true;
  const sides = (order, key, has = all) => featherSidesWithBackdrop(order, T, has, key);
  const none = { top: false, right: false, bottom: false, left: false };

  it('has no open side on the bottom tile, or when every lower tile lacks an image', () => {
    expect(sides(['0,0', 'R', 'D'], '0,0')).toEqual(none);
    expect(sides(['R', '0,0'], 'R')).toEqual(none);
    expect(sides(['0,0', 'R'], 'R', key => key !== '0,0')).toEqual(none);
  });

  it('opens only the sides whose edge line lies over a lower tile', () => {
    // 右侧块 above the centre image: only its left edge runs over the image. Its top and bottom
    // edges lie on the canvas edge, over nothing.
    expect(sides(['0,0', 'R'], 'R')).toEqual({ top: false, right: false, bottom: false, left: true });
    // The centre image above 右侧块: only its right edge runs over it.
    expect(sides(['R', '0,0'], '0,0')).toEqual({ top: false, right: true, bottom: false, left: false });
    // With 右侧块 and 下方块 below, the centre image can feather right and bottom, not top and left.
    expect(sides(['D', 'R', '0,0'], '0,0')).toEqual({ top: false, right: true, bottom: true, left: false });
    // 右下块 sits over 右侧块 (its top) and 下方块 (its left); the centre only touches it at a corner.
    expect(sides(['0,0', 'R', 'D', 'RD'], 'RD')).toEqual({ top: true, right: false, bottom: false, left: true });
  });

  it('ignores lower tiles that do not reach the edge', () => {
    const far = { ...T, FAR: { x: 3, y: 3, w: 1, h: 1 } };
    expect(featherSidesWithBackdrop(['FAR', '0,0'], far, all, '0,0')).toEqual(none);
  });

  it('wires into the card: a side with nothing below and no feather is disabled, a set value stays editable down', () => {
    expect(fn('featherControls')).toContain('const stuck = !open[side] && feather[side] === 0;');
    expect(fn('featherControls')).toContain("${stuck ? 'disabled' : ''}");
    expect(fn('nudgeFeather')).toContain('if (delta > 0 && !featherSides(key)[side])');
    expect(fn('featherSides')).toContain('featherSidesWithBackdrop(stackKeys(), allTiles(), hasOverall, key)');
  });

  it('applies the centre image feather everywhere the other tiles do', () => {
    expect(main).not.toMatch(/CENTER_KEY \? normalizeFeather\(\)/);
    expect(main).not.toMatch(/key !== CENTER_KEY && hasFeather/);
    expect(fn('exportTiles')).toContain('feather: featherFor(key)');
    expect(fn('exportPsd')).toContain("exportTiles(layer, bounds)");
  });
});
