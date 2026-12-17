import { bandHeight, createBandReader, exportScheduler } from './export-pixels.js';
import { crc32 } from './zip.js';

const signature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const text = new TextEncoder();

function chunk(type, data = new Uint8Array()) {
  const result = new Uint8Array(data.length + 12);
  const view = new DataView(result.buffer);
  view.setUint32(0, data.length);
  result.set(text.encode(type), 4);
  result.set(data, 8);
  view.setUint32(data.length + 8, crc32(result.subarray(4, data.length + 8)));
  return result;
}

/** RGB + alpha PNG, with one zlib stream across consecutive IDAT chunks. */
export async function* pngChunks(width, height, tiles, signal, report) {
  if (width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) {
    throw new Error('PNG 尺寸超出格式范围');
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 6;
  yield signature;
  yield chunk('IHDR', header);

  const band = createBandReader(width, tiles);
  const rows = bandHeight(width);
  let top = 0;
  const checkYield = exportScheduler(signal);
  const filtered = new ReadableStream({
    async pull(controller) {
      await checkYield();
      const h = Math.min(rows, height - top);
      const pixels = band.read(top, h);
      const stride = width * 4;
      const data = new Uint8Array((stride + 1) * h);
      for (let row = 0; row < h; row++) {
        const input = row * stride;
        const output = row * (stride + 1);
        data[output] = 1; // PNG Sub filter
        for (let x = 0; x < stride; x++) {
          data[output + 1 + x] = pixels[input + x] - (x >= 4 ? pixels[input + x - 4] : 0);
        }
      }
      controller.enqueue(data);
      top += h;
      report(top / height);
      if (top === height) controller.close();
    },
  });
  try {
    for await (const compressed of filtered.pipeThrough(new CompressionStream('deflate'))) {
      signal.throwIfAborted();
      yield chunk('IDAT', compressed);
    }
    yield chunk('IEND');
  } finally {
    band.close();
  }
}
