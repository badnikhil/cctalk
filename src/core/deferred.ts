import fs from 'node:fs/promises';
import path from 'node:path';

import type { InboundMessage } from '../types/message.js';
import type { Logger } from '../util/logger.js';
import { cctalkHome } from '../util/paths.js';

/**
 * The quiet-hours queue.
 *
 * `quietHours` must **queue rather than reply**: the message is a real question
 * from an allowlisted person and dropping it loses information, but answering at
 * 04:00 is both rude and (ADR-006) a bot-shaped traffic pattern. So it is parked
 * and delivered when the window closes.
 *
 * It is persisted for the same reason dedupe is: a restart during the night
 * would otherwise silently swallow every question asked before it.
 *
 * `InboundMessage.raw` is **dropped** on persist — it is a channel-specific
 * object that may be huge or unserialisable. Nothing downstream of a channel is
 * allowed to depend on `raw`, so replaying without it is safe.
 */

export const DEFAULT_DEFERRED_MAX = 50;
export const DEFAULT_DEFERRED_TTL_MS = 24 * 60 * 60 * 1000;

export interface DeferredItem {
  message: InboundMessage;
  queuedAt: number;
}

export interface DeferredQueue {
  load(): Promise<void>;
  push(message: InboundMessage): Promise<void>;
  size(): number;
  /** Take everything queued (dropping expired items) and clear the queue. */
  drain(): Promise<InboundMessage[]>;
}

export interface JsonDeferredQueueOptions {
  file?: string;
  logger?: Logger;
  now?: () => number;
  maxItems?: number;
  ttlMs?: number;
}

export function defaultDeferredPath(): string {
  return path.join(cctalkHome(), 'deferred.json');
}

export class JsonDeferredQueue implements DeferredQueue {
  readonly #file: string;
  readonly #logger: Logger | undefined;
  readonly #now: () => number;
  readonly #maxItems: number;
  readonly #ttlMs: number;
  #items: DeferredItem[] = [];
  #loaded = false;

  constructor(opts: JsonDeferredQueueOptions = {}) {
    this.#file = opts.file ?? defaultDeferredPath();
    this.#logger = opts.logger;
    this.#now = opts.now ?? (() => Date.now());
    this.#maxItems = opts.maxItems ?? DEFAULT_DEFERRED_MAX;
    this.#ttlMs = opts.ttlMs ?? DEFAULT_DEFERRED_TTL_MS;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const text = await fs.readFile(this.#file, 'utf8');
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        this.#items = parsed.filter(
          (item): item is DeferredItem =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as DeferredItem).queuedAt === 'number' &&
            typeof (item as DeferredItem).message === 'object',
        );
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') this.#logger?.warn({ err, file: this.#file }, 'deferred queue unreadable');
    }
  }

  size(): number {
    return this.#items.length;
  }

  async push(message: InboundMessage): Promise<void> {
    await this.load();
    this.#items.push({ message: { ...message, raw: null }, queuedAt: this.#now() });
    if (this.#items.length > this.#maxItems) {
      // Oldest first: a question from six hours ago is the least useful one.
      const dropped = this.#items.length - this.#maxItems;
      this.#items = this.#items.slice(dropped);
      this.#logger?.warn({ dropped }, 'deferred queue full; dropped oldest messages');
    }
    await this.#persist();
  }

  async drain(): Promise<InboundMessage[]> {
    await this.load();
    if (this.#items.length === 0) return [];
    const cutoff = this.#now() - this.#ttlMs;
    const live = this.#items.filter((item) => item.queuedAt >= cutoff);
    const expired = this.#items.length - live.length;
    if (expired > 0) this.#logger?.warn({ expired }, 'deferred messages expired unanswered');
    this.#items = [];
    await this.#persist();
    return live.map((item) => item.message);
  }

  async #persist(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      await fs.writeFile(this.#file, JSON.stringify(this.#items), { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      this.#logger?.warn({ err, file: this.#file }, 'could not persist deferred queue');
    }
  }
}

/** In-memory variant for tests and for `--no-persist` style runs. */
export class MemoryDeferredQueue implements DeferredQueue {
  #items: DeferredItem[] = [];
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  async load(): Promise<void> {
    /* nothing to load */
  }

  async push(message: InboundMessage): Promise<void> {
    this.#items.push({ message, queuedAt: this.#now() });
  }

  size(): number {
    return this.#items.length;
  }

  async drain(): Promise<InboundMessage[]> {
    const out = this.#items.map((i) => i.message);
    this.#items = [];
    return out;
  }
}
