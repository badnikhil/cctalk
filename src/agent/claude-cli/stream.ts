import type { ChildProcess } from 'node:child_process';

import type { AgentEvent } from '../AgentRunner.js';

/**
 * Small plumbing shared by both runners.
 *
 * `AgentRunner.run()` returns an `AsyncIterable`, but the CLI is push-shaped:
 * events arrive on a `data` handler whenever the pipe feels like it. `AsyncQueue`
 * is the adapter between the two, and `TerminalGate` enforces the one invariant
 * `AgentRunner.ts` states — exactly one `done` **or** one `error` per run.
 */

/**
 * Single-consumer push queue with async iteration.
 *
 * Unbounded on purpose: the producer is a child process whose output we must
 * drain to stop its pipe from filling, and the consumer (core) is a fast loop.
 * Backpressure belongs at the conversation level, where `KeyedQueue` and
 * `Semaphore` already provide it.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  readonly #buffer: T[] = [];
  #waiting: ((result: IteratorResult<T, undefined>) => void) | undefined;
  #closed = false;

  get closed(): boolean {
    return this.#closed;
  }

  push(item: T): void {
    if (this.#closed) return;
    const waiting = this.#waiting;
    if (waiting !== undefined) {
      this.#waiting = undefined;
      waiting({ value: item, done: false });
      return;
    }
    this.#buffer.push(item);
  }

  /** No more items. Buffered items are still delivered before iteration ends. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const waiting = this.#waiting;
    if (waiting !== undefined) {
      this.#waiting = undefined;
      waiting({ value: undefined, done: true });
    }
  }

  #next(): Promise<IteratorResult<T, undefined>> {
    if (this.#buffer.length > 0) {
      const value = this.#buffer.shift() as T;
      return Promise.resolve({ value, done: false });
    }
    if (this.#closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<T, undefined> {
    return { next: () => this.#next() };
  }
}

/**
 * Lets through every event until the first `done`/`error`, then nothing.
 *
 * Without this, a child that emits a `result` and *then* exits non-zero would
 * produce two terminal events, and core would persist a session and report a
 * failure for the same turn.
 */
export class TerminalGate {
  #done = false;

  get terminated(): boolean {
    return this.#done;
  }

  /** Returns the event to forward, or `undefined` if it must be suppressed. */
  admit(event: AgentEvent): AgentEvent | undefined {
    if (this.#done) return undefined;
    if (event.type === 'done' || event.type === 'error') this.#done = true;
    return event;
  }
}

/** SIGTERM, then SIGKILL after a grace period. Safe to call more than once. */
export function killChild(child: ChildProcess, graceMs = 3000): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }, graceMs);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

/** Keep only the tail of a stderr stream, so a chatty child cannot grow memory. */
export class TailBuffer {
  #text = '';
  readonly #max: number;

  constructor(max = 8000) {
    this.#max = max;
  }

  push(chunk: string): void {
    this.#text += chunk;
    if (this.#text.length > this.#max) this.#text = this.#text.slice(-this.#max);
  }

  /** Last `lines` non-empty lines, joined — enough to explain an exit code. */
  tail(lines = 6): string {
    return this.#text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .slice(-lines)
      .join(' | ');
  }
}
