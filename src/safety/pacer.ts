import type { SafetyConfig } from '../config/schema.js';
import { randomBetween, realSleep, type RandomFn, type SleepFn } from './delay.js';

/**
 * Behavioural pacing — the anti-ban layer (ADR-006).
 *
 * cctalk runs on the user's real personal WhatsApp number through an unofficial
 * client. The single most bot-like signal available to WhatsApp's automation
 * detection is *timing*: an answer 200 ms after the question, then four chunks
 * fired back to back in the same tick. So every reply is preceded by a random
 * think-time and every extra chunk by a random typing-time, both from config.
 *
 * The delays are a **product requirement**, not polish. They are injectable
 * (`sleep`) purely so tests do not have to wait for them.
 */
export interface PacerOptions {
  safety: SafetyConfig;
  /** Injected for tests / `--no-delays`. Defaults to a real, abortable sleep. */
  sleep?: SleepFn;
  random?: RandomFn;
}

export class Pacer {
  readonly safety: SafetyConfig;
  readonly #sleep: SleepFn;
  readonly #random: RandomFn;

  constructor(opts: PacerOptions) {
    this.safety = opts.safety;
    this.#sleep = opts.sleep ?? realSleep;
    this.#random = opts.random ?? Math.random;
  }

  /** Randomised think-time before the first chunk of a reply. */
  nextReplyDelayMs(): number {
    return randomBetween(this.safety.minReplyDelayMs, this.safety.maxReplyDelayMs, this.#random);
  }

  /** Randomised typing-time between chunks of a multi-part reply. */
  nextChunkDelayMs(): number {
    return randomBetween(this.safety.minChunkDelayMs, this.safety.maxChunkDelayMs, this.#random);
  }

  /** Wait the pre-reply delay. Returns the delay actually used (for audit/tests). */
  async beforeReply(signal?: AbortSignal): Promise<number> {
    const ms = this.nextReplyDelayMs();
    await this.#sleep(ms, signal);
    return ms;
  }

  /** Wait the inter-chunk delay. */
  async betweenChunks(signal?: AbortSignal): Promise<number> {
    const ms = this.nextChunkDelayMs();
    await this.#sleep(ms, signal);
    return ms;
  }

  /** Escape hatch for anything else that must not happen instantly. */
  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    await this.#sleep(ms, signal);
  }
}
