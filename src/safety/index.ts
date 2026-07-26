/**
 * `src/safety/` — behavioural pacing and volume caps.
 *
 * Why this is a module and not three lines inside the pipeline: the bot runs on
 * a real personal WhatsApp number via an unofficial client (ADR-006), so
 * "behaves like a human being typing" is a functional requirement with its own
 * tests. Everything here is configured from `safety.*` and injectable, so the
 * whole pipeline can be tested without real delays.
 */
export {
  noSleep,
  randomBetween,
  realScheduler,
  realSleep,
  inertScheduler,
  type RandomFn,
  type Scheduler,
  type SleepFn,
  type TimerHandle,
} from './delay.js';
export { Pacer, type PacerOptions } from './pacer.js';
export { TypingKeeper, DEFAULT_TYPING_REFRESH_MS, type TypingKeeperOptions } from './typing.js';
export { Nudge, DEFAULT_NUDGE_AFTER_MS, type NudgeOptions } from './nudge.js';
export { GLOBAL_RATE_KEY, checkGlobalCap, consumeGlobalCap, globalCapPolicy } from './cap.js';
