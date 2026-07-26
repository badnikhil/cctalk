import type { Channel } from '../channels/Channel.js';
import type { Logger } from '../util/logger.js';
import { realScheduler, type Scheduler, type TimerHandle } from './delay.js';

/**
 * Holds a typing indicator for as long as the agent is thinking.
 *
 * Presence on WhatsApp **expires after roughly 10 seconds**, so a single
 * `setTyping(true)` at the start of a 40-second run shows "typing…" for the
 * first ten seconds and then dead air — which reads as a broken bot. This keeps
 * refreshing until `stop()`.
 *
 * Every call is best-effort: a transport that fails to set presence must never
 * fail the answer.
 */
export const DEFAULT_TYPING_REFRESH_MS = 7000;

export interface TypingKeeperOptions {
  channel: Channel;
  conversationId: string;
  /** How often to re-assert presence. Must be below the platform's expiry. */
  refreshMs?: number;
  scheduler?: Scheduler;
  logger?: Logger;
}

export class TypingKeeper {
  readonly #channel: Channel;
  readonly #conversationId: string;
  readonly #refreshMs: number;
  readonly #scheduler: Scheduler;
  readonly #logger: Logger | undefined;

  #timer: TimerHandle = null;
  #running = false;
  /** Number of `setTyping(true)` calls made — asserted in tests. */
  #refreshes = 0;

  constructor(opts: TypingKeeperOptions) {
    this.#channel = opts.channel;
    this.#conversationId = opts.conversationId;
    this.#refreshMs = opts.refreshMs ?? DEFAULT_TYPING_REFRESH_MS;
    this.#scheduler = opts.scheduler ?? realScheduler;
    this.#logger = opts.logger;
  }

  get refreshes(): number {
    return this.#refreshes;
  }

  /** True when this channel can show typing at all. */
  get supported(): boolean {
    return this.#channel.capabilities.typing && typeof this.#channel.setTyping === 'function';
  }

  /** Begin (and keep) the indicator. Fire-and-forget; never throws. */
  start(): void {
    if (!this.supported || this.#running) return;
    this.#running = true;
    this.#tick();
  }

  #tick(): void {
    if (!this.#running) return;
    this.#refreshes += 1;
    void this.#set(true);
    this.#timer = this.#scheduler.setTimer(this.#refreshMs, () => this.#tick());
  }

  /** Clear the indicator. Safe to call when never started, and idempotent. */
  async stop(): Promise<void> {
    if (this.#timer !== null) {
      this.#scheduler.clearTimer(this.#timer);
      this.#timer = null;
    }
    if (!this.#running) return;
    this.#running = false;
    await this.#set(false);
  }

  async #set(on: boolean): Promise<void> {
    const setTyping = this.#channel.setTyping;
    if (!setTyping) return;
    try {
      await setTyping.call(this.#channel, this.#conversationId, on);
    } catch (err) {
      this.#logger?.debug({ err, conversationId: this.#conversationId }, 'setTyping failed');
    }
  }
}
