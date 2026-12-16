import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const pagePath = resolve(process.cwd(), 'src/pages/pose-studio/index.html');
const entryPath = resolve(process.cwd(), 'src/pose-studio/main.js');
const stylePath = resolve(process.cwd(), 'src/pages/pose-studio/page.css');

describe('pose studio page modules', () => {
  it('uses the npm icon module and local page services', () => {
    const entry = readFileSync(entryPath, 'utf8');

    expect(entry).toContain("import { createIcons, icons } from 'lucide'");
    expect(entry).toContain("import 'virtual:mediaforge-theme'");
    expect(entry).not.toContain('window.lucide');
    expect(entry).not.toContain('window.readResponsePayload');
    expect(entry).not.toContain('window.responseErrorMessage');
  });

  it('keeps the legacy path while removing inline styles and event handlers', () => {
    const html = readFileSync(pagePath, 'utf8');
    const css = readFileSync(stylePath, 'utf8');

    expect(html).toContain('../../pose-studio/main.js');
    expect(html).toContain('./page.css');
    expect(html).not.toMatch(/<style\b|<script\s+src="\/static\/vendor|<script\s+src="\/static\/dist\/shared|\sonclick=|\sonchange=|\sstyle=/i);
    expect(css).toContain('.pose-workspace');
  });

  it('lets the .hidden class actually hide the empty-state overlays and preview images', () => {
    // Tailwind's .hidden sits in a cascade layer, so any unlayered display rule on the same element
    // beats it. Both the overlay and the image need an explicit .hidden rule or the placeholder text
    // stays on top of a generated image.
    const css = readFileSync(stylePath, 'utf8');
    const html = readFileSync(pagePath, 'utf8');
    const rule = selector => css.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`, 'g')) || [];
    for (const selector of ['.media-empty', '.media-preview']) {
      expect(rule(selector).some(block => /display\s*:\s*(flex|block)/.test(block))).toBe(true);
      expect(css).toMatch(new RegExp(`${selector.replace('.', '\\.')}\\.hidden\\s*\\{\\s*display\\s*:\\s*none`));
    }
    // The page toggles exactly these ids with the hidden class.
    for (const id of ['posePreviewEmpty', 'outputPreviewEmpty']) {
      expect(html).toMatch(new RegExp(`id="${id}"[^>]*class="media-empty`));
    }
  });

  it('uses delegated pose actions rather than page-global handlers', () => {
    const html = readFileSync(pagePath, 'utf8');
    const entry = readFileSync(entryPath, 'utf8');

    expect(html).toContain('data-pose-action="generate-fbx"');
    expect(html).toContain('data-pose-action="transfer"');
    expect(entry).toContain("event.target.closest('[data-pose-action]')");
    expect(entry).not.toContain('window.generateFbx');
    expect(entry).not.toContain('window.transferPose');
    expect(entry).not.toMatch(/reader\.on(?:load|error)\s*=/);
    expect(entry).toContain("reader.addEventListener('load'");
  });

  describe('transfer model list and reference images', () => {
    const entry = () => readFileSync(entryPath, 'utf8');
    const service = () => readFileSync(resolve(process.cwd(), 'src/services/pose-studio.js'), 'utf8');
    // Code only: comments may legitimately mention the endpoints they replaced.
    const code = text => text.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');

    it('lists and submits models through the pose studio endpoints', () => {
      expect(code(service())).toContain("/api/ai/resources?surface=");
      expect(code(service())).toContain("/api/pose-studio/transfer");
      expect(code(service())).not.toContain('/api/ai/configuration');
      expect(entry()).toContain("getAiResources('pose_studio')");
      expect(entry()).not.toContain('getAiConfiguration');
    });

    it('has no built-in fallback provider that could offer disabled models', () => {
      const source = entry();
      expect(source).not.toContain("'comfly'");
      expect(source).not.toMatch(/models\.(gpt|nano)/);
      expect(source).not.toContain("selectedModel = 'gpt-image-2'");
    });

    it('uploads reference images instead of sending data: URLs', () => {
      const source = entry();
      expect(source).not.toContain('fileToDataUrl');
      expect(source).toContain('uploadReferenceImage');
      expect(service()).toContain("import { upload } from './upload-quota.js'");
      expect(service()).toContain("form.append('files', blob");
    });

    // Run the real initModels/imageProviders/renderProviderControls code against a stubbed DOM.
    function loadModelPicker(resources) {
      const source = entry();
      const start = source.indexOf('function uniqueModels(list)');
      const end = source.indexOf('function setProvider(next)');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const els = {
        providerSelect: { innerHTML: '', value: '' },
        modelSelect: { innerHTML: '', value: '' },
        providerModeBadge: { textContent: '', style: {} },
      };
      const sandbox = {
        String, Set, Map, Array, console,
        document: { getElementById: id => els[id] || null },
        escapeHtml: value => String(value ?? ''),
        PROTOCOL_LABEL: {},
        refreshTransferState: () => {},
        getAiResources: async () => resources,
        aiConnections: [], aiModelsByName: new Map(), selectedProvider: '', selectedModel: '',
      };
      vm.createContext(sandbox);
      vm.runInContext(source.slice(start, end), sandbox);
      return { sandbox, els };
    }

    it('shows only the models returned by the enabled-only endpoint, grouped per connection', async () => {
      const { sandbox, els } = loadModelPicker({
        connections: [
          { id: 'c1', name: 'CloudWise', protocol: 'openai' },
          { id: 'c2', name: 'Omnilojo', protocol: 'omnilojo' },
          { id: 'rh', name: 'rh', protocol: 'runninghub' },
        ],
        models: [
          { id: 'm1', connection_id: 'c1', kind: 'image', upstream_model: 'gpt-image-2' },
          { id: 'm2', connection_id: 'c1', kind: 'chat', upstream_model: 'some-chat' },
          { id: 'm3', connection_id: 'c2', kind: 'image', upstream_model: 'gemini-img' },
          { id: 'm4', connection_id: 'rh', kind: 'image', upstream_model: 'rh-model' },
        ],
      });
      await sandbox.initModels();

      expect(els.providerSelect.innerHTML).toContain('CloudWise');
      expect(els.providerSelect.innerHTML).toContain('Omnilojo');
      expect(els.providerSelect.innerHTML).not.toContain('>rh<'); // RunningHub is excluded
      expect(els.modelSelect.innerHTML).toContain('gpt-image-2');
      expect(els.modelSelect.innerHTML).not.toContain('some-chat'); // non-image kinds are excluded
      expect(sandbox.selectedProvider).toBe('c1');
      expect(sandbox.selectedModel).toBe('gpt-image-2');
      expect(sandbox.aiModelsByName.get('c2::gemini-img').id).toBe('m3');
    });

    it('offers nothing, instead of a hard-coded model, when no image model is enabled', async () => {
      const { sandbox, els } = loadModelPicker({ connections: [{ id: 'c1', name: 'CloudWise' }], models: [] });
      await sandbox.initModels();
      expect(els.providerSelect.innerHTML).toBe('');
      expect(els.modelSelect.innerHTML).toBe('');
      expect(sandbox.selectedModel).toBe('');
    });

    it('also offers nothing when the resources request fails', async () => {
      const { sandbox, els } = loadModelPicker({});
      sandbox.getAiResources = async () => { throw new Error('boom'); };
      await sandbox.initModels();
      expect(els.modelSelect.innerHTML).toBe('');
      expect(sandbox.selectedModel).toBe('');
    });
  });
});
