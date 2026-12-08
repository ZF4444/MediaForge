import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('ComfyUI settings page entry', () => {
  it('owns the HTML shell in frontend and keeps only the legacy feature boundary', () => {
    const html = readFileSync(resolve(process.cwd(), 'src/pages/comfyui-settings/index.html'), 'utf8');
    expect(html).toContain('../../comfyui-settings/runtime.js');
    expect(html).toContain('/static/dist/shared/theme-bootstrap-early.js');
    expect(html).toContain('type="module" blocking="render"');
    expect(html).not.toContain('/static/vendor/js/tailwindcss-cdn.js');
    expect(html).not.toContain('/static/vendor/js/lucide.js');
    expect(html).not.toContain('/static/dist/shared/i18n.js');
    expect(html).not.toContain('/static/dist/shared/theme.js');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/on(?:click|input|change|dblclick)=/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toContain('/static/dist/comfyui-settings/main.js');
  });

  it('uses npm runtime dependencies for Tailwind and icons', () => {
    const runtime = readFileSync(resolve(process.cwd(), 'src/comfyui-settings/runtime.js'), 'utf8');
    expect(runtime).toContain("import '@tailwindcss/browser';");
    expect(runtime).not.toContain("from 'lucide'");
    expect(runtime).not.toContain('window.lucide');
    const config = readFileSync(resolve(process.cwd(), 'vite.config.js'), 'utf8');
    expect(config).toContain("import { createIcons, icons } from 'lucide';");
    expect(config).toContain(".replaceAll('window.lucide', 'lucide')");
    expect(config).toContain("replaceAll('window.StudioI18n', 'StudioI18n')");
    expect(config).toContain("replaceAll('window.StudioTheme', 'StudioTheme')");
    expect(runtime).toContain("import * as comfyUiActions from 'virtual:comfyui-settings-features';");
    expect(runtime).toContain("import 'virtual:mediaforge-i18n';");
    const source = readFileSync(resolve(process.cwd(), 'src/comfyui-settings/main.js'), 'utf8');
    expect(source).not.toContain('window.StudioI18n');
  });

  it('keeps dynamic feature templates free of inline event handlers', () => {
    const sources = [
      'src/comfyui-settings/main.js',
      'src/comfyui-settings/node-graph-editor.js',
      'src/comfyui-settings/field-editor.js',
      'src/comfyui-settings/preview-panel.js',
      'src/comfyui-settings/mini-canvas.js',
      'src/comfyui-settings/comfy-instances.js',
    ].map(path => readFileSync(resolve(process.cwd(), path), 'utf8')).join('\n');
    expect(sources).not.toMatch(/\bon(?:click|input|change|mousedown)=/i);
    expect(sources).not.toContain('window.onmousemove');
    expect(sources).not.toContain('window.onmouseup');
    expect(sources).not.toContain('canvas.onwheel');
    expect(sources).not.toContain('canvas.onmousedown');
    expect(sources).not.toMatch(/input\.onchange\s*=/);
    // The node detail is an in-page panel now, not a floating window.
    expect(sources).not.toContain('popupWheelHandler');
    expect(sources).toContain("input.addEventListener('change'");
    expect(sources).toContain("canvas.addEventListener('wheel', miniCanvasWheelHandler");
    expect(sources).toContain("canvas.addEventListener('mousedown', miniCanvasMouseDownHandler");
    expect(sources).toContain("miniCanvasElement.removeEventListener('wheel', miniCanvasWheelHandler)");
    expect(sources).toContain("miniCanvasElement.removeEventListener('mousedown', miniCanvasMouseDownHandler)");
    expect(sources).toContain("window.addEventListener('mousemove'");
    expect(sources).toContain("window.addEventListener('mouseup'");
    expect(sources).toContain("window.removeEventListener('mousemove', miniCanvasMoveHandler)");
    expect(sources).toContain("window.removeEventListener('mouseup', miniCanvasUpHandler)");
  });

  describe('download workflow JSON', () => {
    const read = path => readFileSync(resolve(process.cwd(), path), 'utf8');
    const featureSource = read('src/comfyui-settings/main.js');

    // Load only the two download functions into a sandbox; the rest of the script needs the full page DOM.
    function loadDownload({ selectedName = '', workflow = null, title = '' } = {}) {
      const start = featureSource.indexOf('function workflowDownloadFilename()');
      const end = featureSource.indexOf('async function onDelete()');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);

      const clicks = [];
      const blobs = [];
      const links = [];
      const status = [];
      const sandbox = {
        JSON, String, Blob: class { constructor(parts, options) { blobs.push({ text: parts.join(''), type: options.type }); } },
        URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
        setTimeout: fn => fn(),
        document: {
          createElement: () => {
            const link = { click: () => clicks.push(link.download), remove: () => {} };
            links.push(link);
            return link;
          },
          body: { appendChild: () => {} },
        },
        tr: key => key,
        setStatus: text => status.push(text),
        selectedName, currentWorkflow: workflow, currentConfig: { title },
      };
      vm.createContext(sandbox);
      vm.runInContext(featureSource.slice(start, end), sandbox);
      return { sandbox, clicks, blobs, links, status };
    }

    it('adds the button next to Save Config and exports the action', () => {
      const html = read('src/pages/comfyui-settings/index.html');
      expect(html).toMatch(/id="downloadJsonBtn"[^>]*data-action="onDownloadJson"/);
      expect(html.indexOf('id="downloadJsonBtn"')).toBeLessThan(html.indexOf('id="saveBtn"'));
      expect(read('vite.config.js')).toContain("'onDownloadJson'");
      expect(read('src/shared/i18n/comfyui-settings.js')).toContain('"comfy.downloadJson"');
    });

    it('shows the button for a loaded workflow, including embedded mode, and hides it when none is loaded', () => {
      const render = featureSource.slice(featureSource.indexOf('function renderEditor()'), featureSource.indexOf('function toggleNodeCard'));
      expect(render).toContain("downloadJsonBtn.style.display = 'none'");
      // Unlike Save Config, the download button must not depend on isEmbeddedMode.
      expect(render).toMatch(/downloadJsonBtn\.style\.display = 'inline-flex'/);
      expect(render).not.toMatch(/downloadJsonBtn\.style\.display = isEmbeddedMode/);
    });

    it('downloads the stored API-format graph as pretty JSON without the field configuration', () => {
      const workflow = { 1: { class_type: 'LoadImage', inputs: { image: 'a.png' } } };
      const { sandbox, blobs, clicks, status } = loadDownload({ selectedName: 'custom/Sam3DBody.json', workflow, title: 'Sam3D' });
      expect(sandbox.onDownloadJson()).toBe(true);
      expect(JSON.parse(blobs[0].text)).toEqual(workflow);
      expect(blobs[0].text).toContain('\n  ');
      expect(blobs[0].type).toContain('application/json');
      expect(clicks).toEqual(['Sam3DBody.json']);
      expect(status).toEqual(['comfy.downloadJsonDone']);
    });

    it('does nothing when no workflow is loaded', () => {
      const { sandbox, blobs, clicks } = loadDownload({ selectedName: '', workflow: null });
      expect(sandbox.onDownloadJson()).toBe(false);
      expect(blobs).toHaveLength(0);
      expect(clicks).toHaveLength(0);
    });

    it.each([
      ['custom/Sam3DBody.json', '', 'Sam3DBody.json'],
      ['Z-Image.json', '', 'Z-Image.json'],
      ['custom/a\\b:c*d.json', '', 'a_b_c_d.json'],
      ['custom/我的工作流.json', '', '我的工作流.json'],
      ['', 'Fallback Title', 'Fallback Title.json'],
      ['', '', 'comfyui-workflow.json'],
    ])('names the file from %j', (selectedName, title, expected) => {
      const { sandbox } = loadDownload({ selectedName, title, workflow: {} });
      expect(sandbox.workflowDownloadFilename()).toBe(expected);
    });
  });
});
