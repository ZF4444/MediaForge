// Server-side copies of the page's images are deleted as soon as they are no longer needed.
//
// Reference uploads and generated results are stored by the backend (the task queue and the image
// edit APIs require it). The page keeps the final images in the browser, so every server copy is
// queued here the moment it exists and removed through POST /api/map-stitch/discard.
//
// The queue lives in IndexedDB, written before any network call, so a refresh, crash or lost
// connection cannot forget a file: the next page load sweeps whatever is still queued. Files that
// are never swept (browser data cleared) fall back to the server's 7-day expiry.

import { apiJson } from '../services/http.js';

// The network call is injectable so tests can observe requests without a server.
let transport = apiJson;
export function setTransportForTests(fn) { transport = fn || apiJson; }

export const DISCARD_BATCH = 20; // must match MAX_DISCARD_FILES in app/routers/map_stitch.py
const DB_NAME = 'mediaforge-map-stitch-cleanup';
const STORE = 'pending';
const MAX_ATTEMPTS = 5;

// Storage backend: IndexedDB in the browser, replaceable in tests.
let backend = null;
export function setStorageForTests(impl) { backend = impl || null; }

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('当前浏览器不支持本地缓存')); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, run) {
  if (backend) return backend(mode, run);
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** A reference upload: only needs its file id. */
export const refEntry = fileId => ({ kind: 'ref', fileId: String(fileId), key: `ref:${fileId}` });
/** A generated result: the task id is what lets the server prove the file belongs to the caller. */
export const resultEntry = (taskId, fileId) => ({
  kind: 'result', fileId: String(fileId), taskId: String(taskId), key: `result:${taskId}:${fileId}`,
});

/** Result files are held until the browser has decoded its own copy; only then may the server drop them. */
export const heldKeys = new Set();

export const pending = {
  list: () => withStore('readonly', store => store.getAll()).then(items => items || []),
  async add(entries) {
    const now = Date.now();
    const rows = entries.filter(entry => entry?.fileId).map(entry => ({ attempts: 0, addedAt: now, ...entry }));
    if (!rows.length) return;
    await withStore('readwrite', store => { rows.forEach(row => store.put(row)); });
  },
  remove: keys => withStore('readwrite', store => { keys.forEach(key => store.delete(key)); }),
  update: rows => withStore('readwrite', store => { rows.forEach(row => store.put(row)); }),
};

/** Request body for one batch; `refs` and `results` together never exceed the server limit. */
export function buildDiscardBody(entries) {
  const refs = [];
  const results = new Map();
  for (const entry of entries) {
    if (entry.kind === 'ref') refs.push(entry.fileId);
    else if (!results.has(entry.taskId)) results.set(entry.taskId, [entry.fileId]);
    else results.get(entry.taskId).push(entry.fileId);
  }
  return { refs, results: [...results].map(([task_id, file_ids]) => ({ task_id, file_ids })) };
}

/**
 * Decide what happens to each queued entry after the server answered.
 * deleted / not_found / rejected leave the queue (nothing more can be done for rejected ones);
 * skipped_referenced stays so the user hears about it and a later sweep can retry.
 */
export function settle(entries, response) {
  const done = new Set([...(response?.deleted || []), ...(response?.not_found || []), ...(response?.rejected || [])]);
  const referenced = new Set(response?.skipped_referenced || []);
  const remove = [];
  const keep = [];
  for (const entry of entries) {
    if (referenced.has(entry.fileId)) keep.push({ ...entry, referenced: true });
    else if (done.has(entry.fileId)) remove.push(entry.key);
    else keep.push(entry);
  }
  return { remove, keep, referencedIds: [...referenced] };
}

let running = null;

/**
 * Delete everything queued. Never throws: cleanup must not interrupt generation, so failures are
 * kept in the queue for the next attempt and reported in the return value.
 */
export function flush({ onReferenced } = {}) {
  // Concurrent callers share one run; a second flush after it ends picks up anything added since.
  if (running) return running.then(() => flush({ onReferenced }));
  running = (async () => {
    const summary = { deleted: 0, remaining: 0, referenced: [], error: '' };
    try {
      let entries = await pending.list();
      // Entries that keep failing are dropped so one bad record cannot block the queue forever;
      // the server's 7-day expiry still removes the file.
      const give = entries.filter(entry => (entry.attempts || 0) >= MAX_ATTEMPTS).map(entry => entry.key);
      if (give.length) await pending.remove(give);
      // A result still being downloaded is held back: deleting it now would lose the image.
      entries = entries.filter(entry => !give.includes(entry.key) && !entry.referenced && !heldKeys.has(entry.key));
      for (let i = 0; i < entries.length; i += DISCARD_BATCH) {
        const batch = entries.slice(i, i + DISCARD_BATCH);
        let response;
        try {
          response = await transport('/api/map-stitch/discard', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buildDiscardBody(batch)),
          });
        } catch (error) {
          summary.error = error?.message || '清理失败';
          await pending.update(batch.map(entry => ({ ...entry, attempts: (entry.attempts || 0) + 1 })));
          continue;
        }
        const outcome = settle(batch, response);
        summary.deleted += (response?.deleted || []).length;
        summary.referenced.push(...outcome.referencedIds);
        if (outcome.remove.length) await pending.remove(outcome.remove);
        if (outcome.keep.length) await pending.update(outcome.keep);
      }
      summary.remaining = (await pending.list()).filter(entry => !entry.referenced).length;
      if (summary.referenced.length) onReferenced?.(summary.referenced);
    } catch (error) {
      summary.error = error?.message || '清理失败';
    }
    return summary;
  })().finally(() => { running = null; });
  return running;
}
