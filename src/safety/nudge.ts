import { realScheduler, type Scheduler, type TimerHandle } from './delay.js';

/**
 * The "still digging…" nudge.
 *
 * A `claude -p` run over a real repository routinely takes 30–90 seconds. On a
 * chat surface that is indistinguishable from "it died", and the human sends the
 * question again — which costs another run and looks like spam. One short
 * progress line after ~25 s fixes both. It fires **once**.
 */
export const DEFAULT_NUDGE_AFTER_MS = 25_000;

export interface NudgeOptions {
  afterMs?: number;
  scheduler?: Scheduler;
  onFire: () => void;
}

export class Nudge {
  readonly #afterMs: number;
  readonly #scheduler: Scheduler;
  readonly #onFire: () => void;
  #timer: TimerHandle = null;
  #fired = false;

  constructor(opts: NudgeOptions) {
    this.#afterMs = opts.afterMs ?? DEFAULT_NUDGE_AFTER_MS;
    this.#scheduler = opts.scheduler ?? realScheduler;
    this.#onFire = opts.onFire;
  }

  get fired(): boolean {
    return this.#fired;
  }

  start(): void {
    if (this.#timer !== null || this.#fired || this.#afterMs <= 0) return;
    this.#timer = this.#scheduler.setTimer(this.#afterMs, () => {
      this.#timer = null;
      this.#fired = true;
      try {
        this.#onFire();
      } catch {
        // A progress ping must never break the run it is reporting on.
      }
    });
  }

  cancel(): void {
    if (this.#timer === null) return;
    this.#scheduler.clearTimer(this.#timer);
    this.#timer = null;
  }
}
