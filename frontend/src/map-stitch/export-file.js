import { downloadBlob } from './compose.js';

const WRITE_BATCH_BYTES = 16 * 1024 * 1024;

export async function openExportFile(filename, mime) {
  if (typeof window.showSaveFilePicker === 'function') {
    let handle;
    try {
      handle = await window.showSaveFilePicker({ suggestedName: filename });
    } catch (error) {
      // Embedded or insecure pages may expose the API but cannot open the picker.
      if (error.name !== 'SecurityError' && error.name !== 'NotSupportedError') throw error;
    }
    if (handle) return handle.createWritable();
  }

  let position = 0;
  const parts = [];
  return {
    write(chunk) {
      const data = chunk.type === 'write' ? chunk.data : chunk;
      if (chunk.type === 'write') position = chunk.position;
      const end = position + data.byteLength;
      // Keep immutable Blob segments so final assembly does not copy all typed arrays again.
      parts.push({ position, blob: new Blob([data]) });
      position = end;
    },
    close() {
      parts.sort((a, b) => a.position - b.position);
      downloadBlob(new Blob(parts.map(part => part.blob), { type: mime }), filename);
      parts.length = 0;
    },
    abort() { parts.length = 0; },
  };
}


/** Combine small contiguous writes, including PSD channels with explicit offsets. */
export async function* batchExportChunks(chunks, signal) {
  let buffer;
  let offset;
  let length = 0;
  const buffered = () => {
    const data = buffer.subarray(0, length);
    return offset === undefined ? data : { type: 'write', position: offset, data };
  };
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    const positioned = chunk.type === 'write';
    const data = positioned ? chunk.data : chunk;
    const position = positioned ? chunk.position : undefined;
    const contiguous = offset === undefined ? position === undefined : position === offset + length;
    if (length && (!contiguous || length + data.byteLength > WRITE_BATCH_BYTES)) {
      yield buffered();
      buffer = undefined;
      length = 0;
    }
    if (data.byteLength >= WRITE_BATCH_BYTES) {
      yield chunk;
      continue;
    }
    if (!length) {
      buffer = new Uint8Array(WRITE_BATCH_BYTES);
      offset = position;
    }
    buffer.set(data, length);
    length += data.byteLength;
  }
  if (length) yield buffered();
}
