import { readdirSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked, Renderer } from 'marked';

export const guideMediaDirectory = fileURLToPath(new URL('../../docs/assets/map-expand', import.meta.url));
const guideMarkdown = new URL('../../docs/地图扩展使用说明.md', import.meta.url);
const guideMediaOutput = 'dist/map-stitch-guide';
const articlePlaceholder = '<!-- map-stitch-guide -->';

const escapeHtml = text => text.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

function renderGuide(markdown, mediaUrl) {
  const parser = new Marked({
    renderer: {
      html(token) {
        return escapeHtml(token.text);
      },
      heading(token) {
        const slug = token.text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
        return `<h${token.depth} id="${slug}">${this.parser.parseInline(token.tokens)}</h${token.depth}>\n`;
      },
      image(token) {
        const href = mediaUrl(token.href);
        return Renderer.prototype.image.call(this, { ...token, href })
          .replace('<img ', '<img loading="lazy" decoding="async" ');
      },
      link(token) {
        if (!token.href.startsWith('assets/map-expand/')) {
          if (token.href.startsWith('#') || /^https?:\/\//i.test(token.href)) {
            return Renderer.prototype.link.call(this, token);
          }
          return this.parser.parseInline(token.tokens);
        }
        const href = mediaUrl(token.href);
        const link = Renderer.prototype.link.call(this, { ...token, href });
        if (href.endsWith('.mp4')) {
          return `<video controls playsinline preload="none" src="${escapeHtml(href)}" aria-label="${escapeHtml(token.text)}"></video>${link}`;
        }
        return link.replace('<a ', '<a download ');
      },
      table(token) {
        return `<div class="guide-table">${Renderer.prototype.table.call(this, token)}</div>\n`;
      },
    },
  });
  return parser.parse(markdown, { async: false });
}

export function mapStitchGuide({ dev }) {
  const readMediaFiles = () => new Set(readdirSync(guideMediaDirectory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(png|webp|mp4)$/i.test(entry.name))
    .map(entry => entry.name));

  return {
    name: 'mediaforge-map-stitch-guide',
    buildStart() {
      if (dev) return;
      for (const name of readMediaFiles()) {
        this.emitFile({
          type: 'asset',
          fileName: `${guideMediaOutput}/${name}`,
          source: readFileSync(resolve(guideMediaDirectory, name)),
        });
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (!html.includes(articlePlaceholder)) return html;

        const mediaFiles = readMediaFiles();
        const mediaUrl = href => {
          const path = decodeURIComponent(href);
          const name = basename(path);
          if (path !== `assets/map-expand/${name}` || !mediaFiles.has(name)) {
            throw new Error(`Invalid map stitch guide asset: ${href}`);
          }
          return dev
            ? `/@fs${guideMediaDirectory}/${encodeURIComponent(name)}`
            : `/static/${guideMediaOutput}/${encodeURIComponent(name)}`;
        };
        const guide = renderGuide(readFileSync(guideMarkdown, 'utf8'), mediaUrl);
        return html.replace(articlePlaceholder, () => guide);
      },
    },
  };
}
