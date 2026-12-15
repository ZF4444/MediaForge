// Layered PSD writer (8-bit RGB + alpha, uncompressed). Each layer is stored as raw channel
// planes, which keeps the writer small and dependency-free. The merged preview is appended
// as the file's composite image so viewers that ignore layers still show the map.

import { MAX_PSD_SIDE } from './geometry.js';

const PSD_SIGNATURE = '8BPS';

function ascii(out, text) {
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i) & 0xff);
}
const u16 = (out, v) => out.push((v >>> 8) & 0xff, v & 0xff);
const u32 = (out, v) => out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
const i16 = (out, v) => u16(out, v < 0 ? 0x10000 + v : v);

function bytes(write) {
  const out = [];
  write(out);
  return new Uint8Array(out);
}

// Layer names are stored as an ASCII Pascal string padded to a multiple of 4 bytes.
function pascalName(name) {
  const raw = Array.from(String(name)).map(ch => ch.charCodeAt(0) & 0x7f);
  const length = Math.min(255, raw.length);
  const padded = 1 + length + ((4 - ((1 + length) % 4)) % 4);
  const out = new Uint8Array(padded);
  out[0] = length;
  for (let i = 0; i < length; i++) out[i + 1] = raw[i];
  return out;
}

function channel(imageData, index) {
  const out = new Uint8Array(imageData.width * imageData.height);
  const data = imageData.data;
  for (let src = index, dst = 0; src < data.length; src += 4, dst++) out[dst] = data[src];
  return out;
}

/**
 * layers: [{ name, hidden, left, top, imageData }], bottom layer first.
 * composite: ImageData of the full canvas.
 */
export function layeredPsdBlob(width, height, composite, layers) {
  if (width > MAX_PSD_SIDE || height > MAX_PSD_SIDE) {
    throw new Error(`PSD 尺寸超过 ${MAX_PSD_SIDE}px，请减少扩展范围后再导出`);
  }
  const chunks = [];
  chunks.push(bytes(out => {
    ascii(out, PSD_SIGNATURE);
    u16(out, 1);
    out.push(0, 0, 0, 0, 0, 0);
    u16(out, 4); // channels
    u32(out, height);
    u32(out, width);
    u16(out, 8); // bit depth
    u16(out, 3); // RGB
    u32(out, 0); // colour mode data
    u32(out, 0); // image resources
  }));

  const records = [];
  const planes = [];
  let recordsLength = 2;
  let planesLength = 0;
  for (const layer of layers) {
    const w = layer.imageData.width;
    const h = layer.imageData.height;
    const planeLength = 2 + w * h;
    const name = pascalName(layer.name);
    const extraLength = 4 + 4 + name.length;
    const record = bytes(out => {
      u32(out, layer.top);
      u32(out, layer.left);
      u32(out, layer.top + h);
      u32(out, layer.left + w);
      u16(out, 4);
      for (const id of [0, 1, 2, -1]) {
        i16(out, id);
        u32(out, planeLength);
      }
      ascii(out, '8BIM');
      ascii(out, 'norm');
      out.push(255, 0, layer.hidden ? 10 : 8, 0);
      u32(out, extraLength);
      u32(out, 0);
      u32(out, 0);
      for (const b of name) out.push(b);
    });
    records.push(record);
    recordsLength += record.length;
    for (const index of [0, 1, 2, 3]) {
      planes.push(bytes(out => u16(out, 0)), channel(layer.imageData, index));
      planesLength += planeLength;
    }
  }

  const rawLength = recordsLength + planesLength;
  const pad = rawLength % 2;
  const infoLength = rawLength + pad;
  chunks.push(bytes(out => {
    u32(out, 4 + infoLength + 4);
    u32(out, infoLength);
    i16(out, layers.length);
  }));
  chunks.push(...records, ...planes);
  if (pad) chunks.push(new Uint8Array([0]));
  chunks.push(bytes(out => u32(out, 0))); // global layer mask info

  chunks.push(bytes(out => u16(out, 0))); // raw image data
  for (const index of [0, 1, 2, 3]) chunks.push(channel(composite, index));
  return new Blob(chunks, { type: 'image/vnd.adobe.photoshop' });
}
