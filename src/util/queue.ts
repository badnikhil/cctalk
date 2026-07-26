/**
 * Concurrency primitives.
 *
 * `KeyedQueue` guarantees **one in-flight job per key**. The key is normally a
 * `conversationId`, which is what keeps a chat's turns strictly ordered and
 * stops a user who fires five messages in a row from spawning five concurrent
 * agent runs against the same session.
 *
 * `Semaphore` is the orthogonal global limit (`agent.maxConcurrent`): at most N
 * agent runs across *all* conversations.
 */

export class QueueOverflowError extends Error {
  readonly key: string;
  readonly depth: number;

  constructor(key: string, depth: number) {
    super(`queue for "${key}" is full (${depth} jobs waiting)`);
    this.name = 'QueueOverflowError';
    this.key = key;
    this.depth = depth;
  }
}

export interface KeyedQueueOptions {
  /**
   * Maximum number of outstanding jobs per key, **including the running one**.
   * Enqueuing beyond it rejects with `QueueOverflowError` instead of letting the
   * backlog grow without bound (a user spamming one chat must not queue 50 agent
   * runs). `Infinity` disables the check.
   */
  maxQueueDepth?: number;
}

interface KeyState {
  /** Tail of the promise chain for this key. */
  tail: Promise<unknown>;
  /** Queued + running, used both for backpressure and for dropping idle keys. */
  outstanding: number;
}

export class KeyedQueue {
  readonly #keys = new Map<string, KeyState>();
  readonly #maxQueueDepth: number;
  #idleWaiters: Array<() => void> = [];

  constructor(opts: KeyedQueueOptions = {}) {
    this.#maxQueueDepth = opts.maxQueueDepth ?? Infinity;
  }

  /**
   * Run `task` after every previously enqueued task for `key` has settled.
   * The returned promise resolves/rejects with the task's own result; a failing
   * task never blocks or breaks the rest of the chain.
   */
  run<T>(key: string, task: () => Promise<T> | T): Promise<T> {
    let state = this.#keys.get(key);
    if (!state) {
      state = { tail: Promise.resolve(), outstanding: 0 };
      this.#keys.set(key, state);
    }

    if (state.outstanding >= this.#maxQueueDepth) {
      const depth = state.outstanding;
      if (depth === 0) this.#keys.delete(key);
      return Promise.reject(new QueueOverflowError(key, depth));
    }

    state.outstanding += 1;

    const result = state.tail.then(() => task());

    // The chain must never reject, or a failed job would poison the tail.
    // Settling happens in this same handler so that `run()`'s awaiter always
    // observes an already-updated queue.
    state.tail = result.then(
      () => this.#settle(key),
      () => this.#settle(key),
    );

    return result;
  }

  #settle(key: string): void {
    const state = this.#keys.get(key);
    if (!state) return;
    state.outstanding -= 1;
    if (state.outstanding <= 0) {
      this.#keys.delete(key);
      if (this.#keys.size === 0) {
        const waiters = this.#idleWaiters;
        this.#idleWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
  }

  /** Queued + running jobs for a key. */
  size(key: string): number {
    return this.#keys.get(key)?.outstanding ?? 0;
  }

  /** Number of keys with any outstanding work. */
  activeKeys(): number {
    return this.#keys.size;
  }

  /** Total queued + running jobs across all keys. */
  pending(): number {
    let total = 0;
    for (const state of this.#keys.values()) total += state.outstanding;
    return total;
  }

  /** Resolve once every key is idle. Used on shutdown. */
  drain(): Promise<void> {
    if (this.#keys.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }
}

/** Counting semaphore for a global "at most N at once" limit. */
export class Semaphore {
  #available: number;
  readonly #waiters: Array<() => void> = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new Error(`Semaphore requires a positive integer permit count, got ${permits}`);
    }
    this.#available = permits;
  }

  get available(): number {
    return this.#available;
  }

  /** Acquire a permit, resolving to the release function. */
  async acquire(): Promise<() => void> {
    if (this.#available > 0) {
      this.#available -= 1;
    } else {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      if (next) next();
      else this.#available += 1;
    };
  }

  /** Run `task` holding a permit; the permit is always released. */
  async run<T>(task: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire();
    try {
      return await task();
    } finally {
      release();
    }
  }
}
