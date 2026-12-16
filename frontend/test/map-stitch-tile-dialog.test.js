import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { layoutPrompt } from '../src/map-stitch/layout-model.js';
import { EXPAND_PROMPT, MAX_ART_STYLE_LENGTH, MAX_STYLE_REFERENCES, STYLE_REFERENCE_PROMPT, tilePrompt } from '../src/map-stitch/generation.js';
import { STYLE_REFERENCE_QUALITY, STYLE_REFERENCE_SCALE } from '../src/map-stitch/compose.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');
const main = src('map-stitch/main.js');
const html = src('pages/map-stitch/index.html');
// Body of a top-level function, up to the next top-level declaration.
const fn = name => {
  const start = main.indexOf(`function ${name}(`);
  const rest = main.slice(start + 1);
  const next = rest.search(/\n(?:async function|function|const|let|\$\(|\/\/ -{10})/);
  return main.slice(start, start + 1 + next);
};

describe('tile API generate prompt (original page Zc)', () => {
  it('uses the base prompt the user chose, word for word', () => {
    expect(EXPAND_PROMPT).toBe('您是一名非常专业的场景画师，擅长绘画isolate场景大地图。 用户会上传一张只有边缘有内容的图片，你将参考图片边缘的内容，补全图中所有透明像素的范围内的图像。整个补全区域保持高分辨率细节和清晰的聚焦，与原图风格统一但更加锐利。 同时您也将结合用户的需求进行补全。 图片无透视感，图片保持高分辨率细节 (high-resolution details), 纹理清晰 (clear textures), 锐利轮廓 (sharp outlines), 细节丰富 (intricate details), 清晰聚焦 (sharp focus)，所有建筑和构筑物都正朝镜头。场景中没有人物、烟雾，看不到远景和天空，不要出现正朝镜头的建筑和构筑物，画面不会因为远景有色差和模糊，自然过渡不同地形');
  });

  it('is only the base prompt when nothing is added', () => {
    expect(tilePrompt({ base: 'BASE' })).toBe('BASE');
    expect(tilePrompt({ base: '  ' })).toBe(EXPAND_PROMPT);
  });

  it('adds request, art style, layout and style note in the original order', () => {
    const text = tilePrompt({ base: 'BASE', extra: ' 废墟广场 ', artStyle: ' 16-bit ', layoutText: 'LAYOUT', styleCount: 2 });
    expect(text).toBe([
      'BASE',
      'Additional user request for this tile: 废墟广场',
      'Art style for this tile (visual treatment only; preserve the map template, requested viewpoint and layout): 16-bit',
      'LAYOUT',
      STYLE_REFERENCE_PROMPT,
    ].join('\n\n'));
  });

  it('skips blank parts and the style note when no style image survived', () => {
    expect(tilePrompt({ base: 'B', extra: '  ', artStyle: '', layoutText: '', styleCount: 0 })).toBe('B');
  });

  it('uses the expansion wording for a tile layout', () => {
    const stroke = { mode: 'brush', colorId: 'road', widthPercent: 4, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] };
    const text = layoutPrompt({ strokes: [stroke], labels: {}, elements: [] }, 1600, 900, 'expansion');
    expect(text.startsWith('本次扩图的布局图例')).toBe(true);
    expect(text.endsWith('保留已有地图的重叠边缘，保持当前视角和画布尺寸。')).toBe(true);
    const first = layoutPrompt({ strokes: [stroke], labels: {}, elements: [] }, 1600, 900);
    expect(first.startsWith('本次地图的布局图例')).toBe(true);
  });

  it('keeps the limits of the original page', () => {
    expect(MAX_STYLE_REFERENCES).toBe(3);
    expect(MAX_ART_STYLE_LENGTH).toBe(1200);
    expect(STYLE_REFERENCE_SCALE).toBe(0.6);
    expect(STYLE_REFERENCE_QUALITY).toBe(0.86);
  });
});

describe('tile API generate dialog wiring', () => {
  it('opens the dialog instead of generating straight away', () => {
    expect(main).toMatch(/case 'tile-generate': openTileDialog\(key\); break;/);
    expect(html).toContain('AI生成');
    expect(html).toMatch(/id="tileBasePrompt"[^>]*readonly/);
    expect(html).toMatch(/id="tileArtInput"[^>]*maxlength="1200"/);
  });

  it('refuses to open for a tile that is generating and pre-fills the last request', () => {
    const body = fn('openTileDialog');
    expect(body).toMatch(/if \(isBusy\(key\)\) \{ toast\('该图块正在生成图片'/);
    expect(body).toContain("$('tileExtraPrompt').value = readLastExtra()");
    expect(body).toContain('session: runtime.session');
  });

  it('rejects a dialog opened before the project was replaced', () => {
    expect(fn('resetState')).toContain('runtime.session++');
    expect(fn('tileDialogFresh')).toContain('tileDialog.session === runtime.session');
    expect(fn('tileDialogFresh')).toContain('地图已更新，请重新打开扩图设置');
    expect(fn('runTileDialog').indexOf('tileDialogFresh()')).toBeLessThan(fn('runTileDialog').indexOf('generateTile('));
    expect(fn('openTileLayout')).toContain('tileDialogFresh()');
  });

  it('remembers the request and passes the dialog choices to the tile task', () => {
    const body = fn('runTileDialog');
    expect(body).toContain('saveLastExtra(extra)');
    expect(body).toContain('await generateTile(key, { custom })');
    expect(html).toMatch(/<span id="tileResolution" class="ms-readonly">/);
    expect(fn('generateTile')).toContain('resolution: format.resolution');
    expect(fn('syncTileDialog')).toContain("tileRunBtn').disabled = !format || !perspective");
    expect(body).toContain('confirmExpansionPerspective(tileDialog.perspective)');
    expect(body).toContain("$('tileArtToggle').checked ?");
  });

  it('draws the tile layout under the neighbours, on the tile canvas', () => {
    expect(fn('templateBlob')).toMatch(/drawLayout\(ctx, layout/);
    expect(src('map-stitch/compose.js')).toMatch(/underlay\?\.\(ctx\);\s*for \(const layer of layers\)/);
    const open = fn('openTileLayout');
    expect(open).toContain("purpose: 'expansion', layers");
    expect(open).toContain('templateFrame(key');
  });

  it('sends style references and the tile layout only for the dialog, keeping the main map ratio', () => {
    const body = fn('generateTile');
    expect(body).toMatch(/if \(custom\) \{[\s\S]*styleReferenceBlob\(entry\)[\s\S]*tilePrompt\(/);
    expect(body).toContain("layoutPrompt(layout, Math.round(width), Math.round(height), 'expansion')");
    expect(body).toContain('ratio: format.ratio');
    expect(body).toContain('releaseReferences(references)');
  });

  it('limits style picks to three other finished tiles', () => {
    expect(fn('styleCandidates')).toContain('k !== key && hasOverall(k)');
    expect(fn('pickTileStyle')).toContain('keys.length >= MAX_STYLE_REFERENCES');
    expect(fn('toggleTileStyle')).toContain('暂无其他已生成的整体层可作为风格参考');
  });
});
