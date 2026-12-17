// Layered PSD writer (8-bit RGB + alpha, lossless ZIP prediction). The merged preview is appended
// as the file's composite image so viewers that ignore layers still show the map.

import { hasFeather, MAX_PSD_SIDE } from './geometry.js';
import { bandHeight, createBandReader, exportScheduler, featherProfile } from './export-pixels.js';

const PSD_BAND_BYTES = 16 * 1024 * 1024;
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

const ZIP_PREDICTION = Uint8Array.of(0, 3);
const PSD_MAX_BYTES = 2 ** 31;
const rgba = [0, 1, 2, -1];

function rectangle(out, layer) {
  u32(out, layer.top);
  u32(out, layer.left);
  u32(out, layer.top + layer.height);
  u32(out, layer.left + layer.width);
}

function layerRecord(layer, channels, lengths = []) {
  const name = pascalName(layer.name);
  const mask = channels.includes(-2);
  return bytes(out => {
    rectangle(out, layer);
    u16(out, channels.length);
    channels.forEach((id, index) => {
      i16(out, id);
      u32(out, lengths[index] ?? 0);
    });
    ascii(out, '8BIMnorm');
    out.push(255, 0, layer.hidden ? 10 : 8, 0);
    u32(out, 8 + name.length + (mask ? 20 : 0));
    u32(out, mask ? 20 : 0);
    if (mask) {
      rectangle(out, layer);
      out.push(255, 0, 0, 0); // default outside the mask, flags, padding
    }
    u32(out, 0); // blending ranges
    for (const byte of name) out.push(byte);
  });
}

const at = (position, data) => ({ type: 'write', position, data });

async function* predictedPlanes(width, height, band, channels, feather, matte, checkYield, advance) {
  const rows = bandHeight(width, PSD_BAND_BYTES, 2048);
  for (const channel of channels) {
    for (let top = 0; top < height; top += rows) {
      await checkYield();
      const count = Math.min(rows, height - top);
      const pixels = channel === -2 ? null : band.read(top, count);
      const data = new Uint8Array(width * count);
      for (let row = 0; row < count; row++) {
        let previous = 0;
        for (let x = 0; x < width; x++) {
          const i = row * width + x;
          const offset = i * 4;
          let value;
          if (channel === -2) {
            value = Math.round(255 * feather.y[top + row] * feather.x[x]);
          } else {
            value = pixels[offset + (channel === -1 ? 3 : channel)];
            if (matte && channel !== -1) value = 255 - Math.round((255 - value) * pixels[offset + 3] / 255);
          }
          data[i] = value - previous;
          previous = value;
        }
      }
      yield data;
      advance(data.length);
    }
  }
}

async function* deflate(chunks) {
  const iterator = chunks[Symbol.asyncIterator]();
  const stream = new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() { return iterator.return(); },
  });
  yield* stream.pipeThrough(new CompressionStream('deflate'));
}

function psdHeader(width, height, count, infoLength) {
  return bytes(out => {
    ascii(out, PSD_SIGNATURE);
    u16(out, 1);
    out.push(0, 0, 0, 0, 0, 0);
    u16(out, 4);
    u32(out, height);
    u32(out, width);
    u16(out, 8);
    u16(out, 3);
    u32(out, 0);
    u32(out, 0);
    u32(out, infoLength + 8);
    u32(out, infoLength);
    i16(out, -count); // the fourth composite channel is merged transparency
  });
}

/** PSD v1. Write compressed channels in order, then fill their lengths in the reserved header. */
export async function* psdChunks(width, height, composite, layers, signal, report) {
  if (width > MAX_PSD_SIDE || height > MAX_PSD_SIDE) {
    throw new Error(`PSD 尺寸超过 ${MAX_PSD_SIDE}px，请减少扩展范围后再导出`);
  }
  if (layers.length > 32767) throw new Error('PSD 图层数量超过格式上限');
  const records = layers.map(layer => ({
    layer, channels: hasFeather(layer.feather) ? [...rgba, -2] : rgba, lengths: [],
  }));
  const headerLength = psdHeader(width, height, records.length, 0).length;
  const dataStart = records.reduce((size, { layer, channels }) =>
    size + layerRecord(layer, channels).length, headerLength);
  let position = dataStart;
  const total = width * height * 4 + records.reduce((sum, { layer, channels }) =>
    sum + layer.width * layer.height * channels.length, 0);
  let processed = 0;
  const advance = phase => count => {
    processed += count;
    report(processed / total, phase);
  };
  const advanceLayer = advance('正在压缩图层与蒙版');
  const advanceComposite = advance('正在压缩合成预览');
  const checkYield = exportScheduler(signal);

  function write(data) {
    signal.throwIfAborted();
    const offset = position;
    position += data.length;
    if (position >= PSD_MAX_BYTES) throw new Error('压缩后的 PSD 文件超过 2 GiB，请减少图层或地图范围');
    return at(offset, data);
  }

  for (const { layer, channels, lengths } of records) {
    const { width: w, height: h } = layer;
    const band = createBandReader(w, [{ ...layer, left: 0, top: 0, feather: null }]);
    const feather = channels.includes(-2) ? featherProfile(layer) : null;
    try {
      for (const channel of channels) {
        const start = position;
        yield write(ZIP_PREDICTION);
        for await (const data of deflate(predictedPlanes(w, h, band, [channel], feather, false, checkYield, advanceLayer))) {
          yield write(data);
        }
        lengths.push(position - start);
      }
    } finally {
      band.close();
    }
  }

  const unpaddedLength = position - headerLength + 2; // includes the signed layer count
  const pad = unpaddedLength % 2;
  const infoLength = unpaddedLength + pad;
  yield write(new Uint8Array(pad + 4)); // optional padding and empty global layer mask
  yield write(ZIP_PREDICTION);
  const band = createBandReader(width, composite);
  try {
    for await (const data of deflate(predictedPlanes(width, height, band, rgba, null, true, checkYield, advanceComposite))) {
      yield write(data);
    }
  } finally {
    band.close();
  }

  yield at(0, psdHeader(width, height, records.length, infoLength));
  position = headerLength;
  for (const { layer, channels, lengths } of records) {
    const record = layerRecord(layer, channels, lengths);
    yield at(position, record);
    position += record.length;
  }
}
