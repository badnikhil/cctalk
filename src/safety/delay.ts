/**
 * Injectable time primitives.
 *
 * Every sleep in cctalk goes through a `SleepFn` and every timer through a
 * `Scheduler`, so tests can run the whole pipeline — including the
 * anti-ban pacing — without waiting a single real millisecond, and the console
 * harness can turn the delays off with `--no-delays`.
 */

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;
export type RandomFn = () => number;

/** Real sleep. Resolves early (never rejects) when `signal` aborts. */
export const realSleep: SleepFn = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    // Do not keep the process alive just to finish a politeness delay.
    if (typeof timer.unref === 'function') timer.unref();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** A sleep that returns immediately. Used by `--no-delays` and by tests. */
export const noSleep: SleepFn = () => Promise.resolve();

/** Uniform integer in `[min, max]`. Tolerates a reversed pair. */
export function randomBetween(min: number, max: number, random: RandomFn = Math.random): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  if (hi <= lo) return Math.max(0, Math.round(lo));
  return Math.max(0, Math.round(lo + random() * (hi - lo)));
}

export type TimerHandle = { readonly __timer: unique symbol } | unknown;

/**
 * One-shot timer port. `TypingKeeper` and the "still digging" nudge use this
 * instead of `setTimeout` directly so a test can drive them deterministically
 * (an injected fake `sleep` that resolves instantly would spin a refresh loop).
 */
export interface Scheduler {
  setTimer(ms: number, fn: () => void): TimerHandle;
  clearTimer(handle: TimerHandle): void;
}

export const realScheduler: Scheduler = {
  setTimer(ms, fn) {
    const timer = setTimeout(fn, ms);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  },
  clearTimer(handle) {
    if (handle !== undefined && handle !== null) clearTimeout(handle as NodeJS.Timeout);
  },
};

/** A scheduler that never fires. Handy for tests that do not care about timers. */
export const inertScheduler: Scheduler = {
  setTimer: () => null,
  clearTimer: () => undefined,
};
