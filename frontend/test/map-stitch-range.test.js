import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { paintRange } from '../src/map-stitch/range.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');
const html = src('pages/map-stitch/index.html');
const css = src('pages/map-stitch/page.css');
const fakeInput = (min, max, value) => {
  const props = {};
  return { min: String(min), max: String(max), value: String(value), style: { setProperty: (k, v) => { props[k] = v; } }, props };
};

describe('map expand sliders', () => {
  it('fills the track up to the value', () => {
    const a = fakeInput(0, 50, 15); paintRange(a); expect(a.props['--ms-fill']).toBe('30%');
    const b = fakeInput(4, 100, 4); paintRange(b); expect(b.props['--ms-fill']).toBe('0%');
    const c = fakeInput(4, 100, 100); paintRange(c); expect(c.props['--ms-fill']).toBe('100%');
  });

  it('uses the slim style on every slider of the page', () => {
    const ranges = html.match(/<input[^>]*type="range"[^>]*>/g);
    expect(ranges.length).toBe(4);
    for (const tag of ranges) expect(tag).toContain('ms-range');
  });

  it('has a 4px track, a 14px thumb and overrides the theme\'s thick background', () => {
    expect(css).toMatch(/input\.ms-range\[type=range\] \{[^}]*background:transparent !important/);
    expect(css).toMatch(/::-webkit-slider-runnable-track \{[^}]*height:4px/);
    expect(css).toMatch(/::-webkit-slider-thumb \{[^}]*width:14px; height:14px/);
    expect(css).toContain('var(--ms-fill)');
  });

  it('repaints when code sets a value', () => {
    expect(src('map-stitch/main.js')).toMatch(/paintRange\(\$\('hOverlap'\)\)/);
    expect(src('map-stitch/layout-editor.js')).toContain('paintRange(dom.widthInput)');
    expect(src('map-stitch/layout-editor.js')).toContain('paintRange(dom.sizeInput)');
  });
});

describe('feature name', () => {
  it('is 地图扩展 everywhere it is shown', () => {
    expect(src('shared/i18n/common.js')).toContain('"nav.mapStitch": { zh: "地图扩展"');
    expect(src('index/main.js')).toContain("'map-stitch': ['地图扩展', '定制工具']");
    expect(src('pages/index/index.html')).toContain('data-i18n="nav.mapStitch">地图扩展</span>');
    expect(html).toContain('<h1 class="ms-title">地图扩展</h1>');
    expect(html).not.toContain('地图拼接');
  });
});

describe('confirm dialog and toasts', () => {
  it('are styled on this page: the confirm dialog centred, toasts at the bottom centre', () => {
    expect(css).toMatch(/\.wf-dialog \{[^}]*margin:auto/);
    expect(css).toMatch(/\.wf-dialog::backdrop/);
    expect(css).toMatch(/\.wf-toasts \{[^}]*position:fixed; left:50%; bottom:32px[^}]*transform:translateX\(-50%\)/);
    expect(css).toMatch(/\.wf-btn-danger \{/);
  });
});

