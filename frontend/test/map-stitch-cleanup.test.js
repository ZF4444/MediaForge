import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildDiscardBody, flush, heldKeys, pending, refEntry, resultEntry, setStorageForTests, setTransportForTests, settle,
} from '../src/map-stitch/cleanup.js';

const src = file => readFileSync(resolve(process.cwd(), 'src', file), 'utf8');

// Minimal stand-in for the IndexedDB object store the module talks to.
function memoryStorage() {
  const rows = new Map();
  const store = {
    getAll: () => ({ result: [...rows.values()].map(row => ({ ...row })) }),
    put: row => { rows.set(row.key, { ...row }); },
    delete: key => { rows.delete(key); },
  };
  // Like the real withStore, resolve with the request's `result`, not the request object itself.
  return { rows, backend: (_mode, run) => Promise.resolve(run(store)?.result) };
}

let memory;
let requests;
let respond;

beforeEach(() => {
  memory = memoryStorage();
  requests = [];
  respond = body => ({ deleted: [...body.refs, ...body.results.flatMap(r => r.file_ids)], skipped_referenced: [], not_found: [], rejected: [] });
  heldKeys.clear();
  setStorageForTests(memory.backend);
  setTransportForTests(async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return respond(body);
  });
});

describe('discard request body', () => {
  it('sends reference ids as refs and result ids grouped by their task', () => {
    const body = buildDiscardBody([refEntry('r1'), resultEntry('t1', 'a'), resultEntry('t1', 'b'), resultEntry('t2', 'c')]);
    expect(body).toEqual({
      refs: ['r1'],
      results: [{ task_id: 't1', file_ids: ['a', 'b'] }, { task_id: 't2', file_ids: ['c'] }],
    });
  });
});

describe('settling a server answer', () => {
  const entries = [refEntry('a'), refEntry('b'), refEntry('c'), refEntry('d')];

  it('drops deleted, not_found and rejected entries and keeps referenced ones', () => {
    const out = settle(entries, { deleted: ['a'], not_found: ['b'], rejected: ['c'], skipped_referenced: ['d'] });
    expect(out.remove.sort()).toEqual(['ref:a', 'ref:b', 'ref:c']);
    expect(out.keep.map(entry => entry.fileId)).toEqual(['d']);
    expect(out.keep[0].referenced).toBe(true);
    expect(out.referencedIds).toEqual(['d']);
  });

  it('keeps an entry the server did not mention so it is retried', () => {
    const out = settle(entries, { deleted: ['a'] });
    expect(out.keep.map(entry => entry.fileId).sort()).toEqual(['b', 'c', 'd']);
  });
});

describe('flushing the queue', () => {
  it('deletes queued files and empties the queue', async () => {
    await pending.add([refEntry('r1'), resultEntry('t1', 'img1')]);
    const summary = await flush();
    expect(requests).toHaveLength(1);
    expect(requests[0].refs).toEqual(['r1']);
    expect(requests[0].results).toEqual([{ task_id: 't1', file_ids: ['img1'] }]);
    expect(summary.deleted).toBe(2);
    expect(memory.rows.size).toBe(0);
  });

  it('sends nothing when the queue is empty', async () => {
    await flush();
    expect(requests).toHaveLength(0);
  });

  it('does not delete a file whose task is still running (held)', async () => {
    const running = refEntry('in-use');
    heldKeys.add(running.key);
    await pending.add([running, refEntry('done')]);
    await flush();
    expect(requests[0].refs).toEqual(['done']);
    expect(memory.rows.has('ref:in-use')).toBe(true);
  });

  it('deletes the held file once it is released', async () => {
    const entry = refEntry('in-use');
    heldKeys.add(entry.key);
    await pending.add([entry]);
    await flush();
    heldKeys.delete(entry.key);
    await flush();
    expect(requests.map(body => body.refs)).toEqual([['in-use']]);
  });

  it('keeps everything queued when the request fails, and counts the attempt', async () => {
    await pending.add([refEntry('r1')]);
    setTransportForTests(async () => { throw new Error('offline'); });
    const summary = await flush();
    expect(summary.error).toBe('offline');
    expect(memory.rows.get('ref:r1').attempts).toBe(1);
  });

  it('retries on the next flush and succeeds', async () => {
    await pending.add([refEntry('r1')]);
    setTransportForTests(async () => { throw new Error('offline'); });
    await flush();
    setTransportForTests(async (_url, options) => respond(JSON.parse(options.body)));
    const summary = await flush();
    expect(summary.deleted).toBe(1);
    expect(memory.rows.size).toBe(0);
  });

  it('gives up on an entry after repeated failures instead of retrying forever', async () => {
    await pending.add([{ ...refEntry('stuck'), attempts: 5 }]);
    await flush();
    expect(requests).toHaveLength(0);
    expect(memory.rows.size).toBe(0);
  });

  it('keeps a referenced file queued, reports it once, and does not resend it', async () => {
    await pending.add([refEntry('used')]);
    respond = () => ({ deleted: [], skipped_referenced: ['used'], not_found: [], rejected: [] });
    const seen = [];
    await flush({ onReferenced: ids => seen.push(...ids) });
    expect(seen).toEqual(['used']);
    expect(memory.rows.get('ref:used').referenced).toBe(true);
    requests.length = 0;
    await flush();
    expect(requests).toHaveLength(0);
  });

  it('splits more than 20 files into several requests', async () => {
    await pending.add(Array.from({ length: 45 }, (_, i) => refEntry(`r${i}`)));
    await flush();
    expect(requests.map(body => body.refs.length)).toEqual([20, 20, 5]);
    expect(memory.rows.size).toBe(0);
  });

  it('never rejects: a storage failure is reported, not thrown', async () => {
    setStorageForTests(() => Promise.reject(new Error('quota')));
    const summary = await flush();
    expect(summary.error).toBe('quota');
  });

  it('shares one run between overlapping callers and still processes later additions', async () => {
    await pending.add([refEntry('a')]);
    const first = flush();
    const second = flush();
    await Promise.all([first, second]);
    await pending.add([refEntry('b')]);
    await flush();
    expect(requests.flatMap(body => body.refs).sort()).toEqual(['a', 'b']);
  });
});

describe('result hand-over', () => {
  it('keeps the server copy held and queued when the download cannot be decoded', async () => {
    const { fetchResult } = await import('../src/map-stitch/generation.js');
    const entry = resultEntry('t1', 'img1');
    heldKeys.add(entry.key);
    await pending.add([entry]);
    globalThis.fetch = async () => ({ ok: true, blob: async () => new Blob(['broken']) });
    await expect(fetchResult({ url: '/api/files/img1/preview', cleanup: entry }, () => { throw new Error('bad image'); }))
      .rejects.toThrow('bad image');
    expect(heldKeys.has(entry.key)).toBe(true);
    expect(memory.rows.has(entry.key)).toBe(true);
    await flush();
    expect(requests).toHaveLength(0);
  });

  it('releases the copy once the browser has decoded it, so the next sweep deletes it', async () => {
    const { fetchResult } = await import('../src/map-stitch/generation.js');
    const entry = resultEntry('t1', 'img1');
    heldKeys.add(entry.key);
    await pending.add([entry]);
    globalThis.fetch = async () => ({ ok: true, blob: async () => new Blob(['png']) });
    const value = await fetchResult({ url: '/api/files/img1/preview', cleanup: entry }, async blob => blob.size);
    expect(value).toBe(3);
    await flush();
    expect(requests[0].results).toEqual([{ task_id: 't1', file_ids: ['img1'] }]);
  });
});

describe('wiring into the page', () => {
  const generation = src('map-stitch/generation.js');
  const main = src('map-stitch/main.js');

  it('tags reference uploads with the page purpose', () => {
    expect(generation).toContain("REFERENCE_PURPOSE = 'map-stitch-ref'");
    expect(generation).toContain('{ purpose: REFERENCE_PURPOSE }');
  });

  it('queues and holds every upload and result before any later network step', () => {
    expect(generation).toMatch(/heldKeys\.add\(entry\.key\);\s*await pending\.add\(\[entry\]\)/);
  });

  it('releases submitted references however the task ends', () => {
    expect(generation).toMatch(/try \{\s*return await submitAndWait[\s\S]*finally \{[\s\S]*releaseReferences\(references\)/);
  });

  it('only releases a result after the browser has decoded it', () => {
    const body = generation.slice(generation.indexOf('export async function fetchResult'));
    const decode = body.indexOf('await decode(blob)');
    const release = body.indexOf('heldKeys.delete');
    expect(decode).toBeGreaterThan(-1);
    expect(release).toBeGreaterThan(decode);
  });

  it('sweeps after every task and on page load', () => {
    expect((main.match(/sweepServerCopies\(\);/g) || []).length).toBeGreaterThanOrEqual(4);
    expect(main).toMatch(/Not awaited\.\s*sweepServerCopies\(\)/);
  });

  it('tells the user the truth about stopped tasks', () => {
    expect(main).toContain('不会被自动清理');
    expect(main).toContain('7 天');
  });

  it('never fetches generated images directly any more', () => {
    expect(main).not.toContain('fetchImageBlob');
  });
});
