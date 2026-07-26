import type { RunSummary } from '../commands/types.js';

/**
 * The in-flight agent runs.
 *
 * Exists so `/stop` has something to abort and `/status` has something to
 * report. Keyed by the conversation key (see `session.ts`), which the serial
 * queue guarantees is unique among running jobs.
 */

export interface RunInfo {
  channel: string;
  conversationId: string;
  contactId: string;
  sessionId?: string;
}

export interface RunHandle {
  readonly key: string;
  readonly signal: AbortSignal;
  /** Record the session id once the runner reports it (shows up in `/status`). */
  setSessionId(sessionId: string): void;
  /** Remove from the registry. Idempotent; always call it in a `finally`. */
  end(): void;
  readonly aborted: boolean;
}

interface Entry {
  info: RunInfo;
  controller: AbortController;
  startedAt: number;
}

export class RunRegistry {
  readonly #runs = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  get size(): number {
    return this.#runs.size;
  }

  /**
   * Register a run. `parentSignal` (the per-message signal, aborted on shutdown)
   * is chained in, so a shutdown or a message-level timeout cancels the run too.
   */
  begin(key: string, info: RunInfo, parentSignal?: AbortSignal): RunHandle {
    const controller = new AbortController();
    const entry: Entry = { info, controller, startedAt: this.#now() };

    const onParentAbort = (): void => controller.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason);
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    // A key can only have one run at a time (the serial queue guarantees it);
    // if one is somehow still there, abort it rather than orphan it.
    this.#runs.get(key)?.controller.abort('replaced by a newer run');
    this.#runs.set(key, entry);

    let ended = false;
    return {
      key,
      signal: controller.signal,
      setSessionId: (sessionId: string) => {
        entry.info.sessionId = sessionId;
      },
      end: () => {
        if (ended) return;
        ended = true;
        parentSignal?.removeEventListener('abort', onParentAbort);
        if (this.#runs.get(key) === entry) this.#runs.delete(key);
      },
      get aborted() {
        return controller.signal.aborted;
      },
    };
  }

  /** Abort the run for `key`. Returns false when nothing is running there. */
  abort(key: string, reason: string): boolean {
    const entry = this.#runs.get(key);
    if (!entry) return false;
    entry.controller.abort(reason);
    return true;
  }

  /** Abort everything (shutdown). Returns how many were aborted. */
  abortAll(reason: string): number {
    let count = 0;
    for (const entry of this.#runs.values()) {
      entry.controller.abort(reason);
      count += 1;
    }
    return count;
  }

  isRunning(key: string): boolean {
    return this.#runs.has(key);
  }

  list(): RunSummary[] {
    return [...this.#runs.entries()].map(([key, entry]) => ({
      key,
      channel: entry.info.channel,
      conversationId: entry.info.conversationId,
      contactId: entry.info.contactId,
      startedAt: entry.startedAt,
      ...(entry.info.sessionId !== undefined ? { sessionId: entry.info.sessionId } : {}),
    }));
  }
}
