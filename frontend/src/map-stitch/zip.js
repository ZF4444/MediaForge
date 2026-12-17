// Minimal ZIP (STORE, no compression) reader/writer. The project files only contain PNG/JPEG
// images and a small JSON manifest, which are already compressed or tiny, so skipping DEFLATE
// avoids a new npm dependency without a meaningful size cost.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let crcTable = null;
function table() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

export function crc32(bytes, previous = 0) {
  const t = table();
  let c = previous ^ 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return encoder.encode(value);
  if (value && typeof value.arrayBuffer === 'function') return new Uint8Array(await value.arrayBuffer());
  throw new Error('不支持的 ZIP 条目类型');
}

const u16 = n => [n & 0xff, (n >>> 8) & 0xff];
const u32 = n => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];

/** entries: [{ name, data: Blob | Uint8Array | string }]. Returns a Blob. */
export async function createZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(String(entry.name));
    const data = await toBytes(entry.data);
    const crc = crc32(data);
    // 0x0800 = UTF-8 file names.
    const local = new Uint8Array([
      ...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21),
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0),
    ]);
    parts.push(local, name, data);
    central.push({ name, crc, size: data.length, offset });
    offset += local.length + name.length + data.length;
  }
  const centralStart = offset;
  for (const item of central) {
    const header = new Uint8Array([
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21),
      ...u32(item.crc), ...u32(item.size), ...u32(item.size), ...u16(item.name.length),
      ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(item.offset),
    ]);
    parts.push(header, item.name);
    offset += header.length + item.name.length;
  }
  const centralSize = offset - centralStart;
  parts.push(new Uint8Array([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(central.length), ...u16(central.length),
    ...u32(centralSize), ...u32(centralStart), ...u16(0),
  ]));
  return new Blob(parts, { type: 'application/zip' });
}

/** Read a STORE-only ZIP. Returns Map<name, Uint8Array>. Rejects compressed entries clearly. */
export async function readZip(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('不是有效的 ZIP 文件');
  const count = view.getUint16(end + 10, true);
  let pos = view.getUint32(end + 16, true);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) throw new Error('ZIP 目录已损坏');
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLength));
    pos += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('ZIP 条目已损坏');
    const localName = view.getUint16(localOffset + 26, true);
    const localExtra = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localName + localExtra;
    if (method === 0) {
      files.set(name, bytes.subarray(start, start + compressedSize));
    } else if (method === 8 && typeof DecompressionStream === 'function') {
      // Archives produced by other tools (e.g. JSZip with DEFLATE) are still readable.
      const stream = new Blob([bytes.subarray(start, start + compressedSize)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      files.set(name, new Uint8Array(await new Response(stream).arrayBuffer()));
    } else {
      throw new Error(`不支持的 ZIP 压缩方式（${method}）：${name}`);
    }
  }
  return files;
}

export function bytesToText(bytes) {
  return decoder.decode(bytes);
}

/** Stream STORE entries using data descriptors. Project ZIPs retain their existing writer. */
export async function* streamZip(entries) {
  const central = [];
  let offset = 0;
  const flags = 0x0808; // UTF-8 and data descriptor
  const limit = 0xffffffff;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const start = offset;
    const header = new Uint8Array([
      ...u32(0x04034b50), ...u16(20), ...u16(flags), ...u16(0), ...u16(0), ...u16(0x21),
      ...u32(0), ...u32(0), ...u32(0), ...u16(name.length), ...u16(0), ...name,
    ]);
    yield header;
    offset += header.length;
    let size = 0;
    let crc = 0;
    for await (const data of entry.chunks) {
      if (offset + data.length >= limit) throw new Error('图层 ZIP 超出 4 GiB 格式上限，请分别导出各层 PNG');
      crc = crc32(data, crc);
      size += data.length;
      offset += data.length;
      yield data;
    }
    yield new Uint8Array([...u32(0x08074b50), ...u32(crc), ...u32(size), ...u32(size)]);
    offset += 16;
    central.push({ name, crc, size, start });
  }
  const centralStart = offset;
  for (const { name, crc, size, start } of central) {
    const header = new Uint8Array([
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(flags), ...u16(0), ...u16(0), ...u16(0x21),
      ...u32(crc), ...u32(size), ...u32(size), ...u16(name.length),
      ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(start), ...name,
    ]);
    yield header;
    offset += header.length;
  }
  if (offset + 22 >= limit) throw new Error('图层 ZIP 超出 4 GiB 格式上限，请分别导出各层 PNG');
  yield new Uint8Array([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(central.length), ...u16(central.length),
    ...u32(offset - centralStart), ...u32(centralStart), ...u16(0),
  ]);
}
