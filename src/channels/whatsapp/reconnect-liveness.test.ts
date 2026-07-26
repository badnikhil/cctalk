import { describe, expect, it } from 'vitest';
import { defaultSetTimer } from './index.js';

/**
 * Regression guard for ADR-028.
 *
 * The first real pairing died here. WhatsApp sent the expected `515 restart
 * required`, the socket closed, a reconnect was scheduled with delay 0 — and the
 * process exited silently, because that timer was the only thing left that could
 * have held the event loop open and it had been `unref()`d.
 *
 * The symptom is brutal to diagnose: no error, no stack, no exit message. The
 * daemon simply is not running any more, and `creds.json` is half written.
 *
 * A timer that has been unref'd reports `hasRef() === false`.
 */
describe('the reconnect timer keeps the process alive', () => {
  it('is referenced, so a pending reconnect cannot let node exit', () => {
    const handles: NodeJS.Timeout[] = [];
    const realSetTimeout = globalThis.setTimeout;

    // Capture the underlying handle without depending on internals.
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      const h = realSetTimeout(fn, ms);
      handles.push(h);
      return h;
    }) as unknown as typeof globalThis.setTimeout;

    try {
      const timer = defaultSetTimer(() => undefined, 5_000);
      expect(handles).toHaveLength(1);
      expect(handles[0]?.hasRef()).toBe(true);
      timer.cancel();
    } finally {
      globalThis.setTimeout = realSetTimeout;
      for (const h of handles) clearTimeout(h);
    }
  });

  it('cancel() actually clears the timer', async () => {
    let fired = false;
    const timer = defaultSetTimer(() => {
      fired = true;
    }, 1);
    timer.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(fired).toBe(false);
  });
});
