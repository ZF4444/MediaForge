import { expect, it, vi } from 'vitest';
import { exportScheduler } from '../src/map-stitch/export-pixels.js';

it('continues an export when timers cannot run and still handles cancellation', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
    throw new Error('The export must not depend on timers');
  });
  try {
    const controller = new AbortController();
    const checkpoint = exportScheduler(controller.signal);
    now.mockReturnValue(20);
    await checkpoint();
    now.mockReturnValue(40);
    const waiting = checkpoint();
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    timer.mockRestore();
    now.mockRestore();
  }
});
