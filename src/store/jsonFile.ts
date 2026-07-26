import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { defaultAuditPath, defaultStatePath } from '../util/paths.js';
import { KeyedQueue } from '../util/queue.js';
import type { Logger } from '../util/logger.js';
import type {
  AuditEvent,
  RateLimitDecision,
  RateLimitPolicy,
  SessionMeta,
  SessionRecord,
  Store,
} from './Store.js';

/**
 * JSON-file `Store`.
 *
 * Durability rules:
 *  - every mutation is persisted before its promise resolves (dedupe that only
 *    lived in memory would re-answer every message after a crash);
 *  - writes are atomic: temp file -> fsync -> rename, so a kill -9 mid-write can
 *    never leave a truncated `state.json`;
 *  - writes are serialised through a one-key queue and coalesced, so a burst of
 *    mutations costs one write, not N;
 *  - a corrupt file is moved aside and the daemon starts clean rather than
 *    refusing to boot.
 *
 * The audit log is a separate append-only JSONL file — never rewritten, so it
 * cannot be lost to a state rewrite.
 */

const STATE_VERSION = 1;
const WRITE_KEY = 'state';
const AUDIT_KEY = 'audit';
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

const DEFAULT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEDUPE_MAX_ENTRIES = 5000;

interface RateRecord {
  minuteStart: number;
  minuteCount: number;
  dayStart: number;
  dayCount: number;
}

interface PersistedState {
  version: number;
  sessions: Record<string, SessionRecord>;
  /** messageId -> first-seen timestamp (ms). */
  seen: Record<string, number>;
  rate: Record<string, RateRecord>;
}

function emptyState(): PersistedState {
  return { version: STATE_VERSION, sessions: {}, seen: {}, rate: {} };
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfMinute(ts: number): number {
  return Math.floor(ts / 60_000) * 60_000;
}

function nextLocalDay(ts: number): number {
  const d = new Date(startOfLocalDay(ts));
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

export interface JsonFileStoreOptions {
  /** State file path. Default `~/.cctalk/state.json` (honours `$CCTALK_HOME`). */
  statePath?: string;
  /** Audit log path. Default `~/.cctalk/audit.jsonl`. */
  auditPath?: string;
  logger?: Logger;
  /** How long a messageId stays in the dedupe set. Default 24 h. */
  dedupeTtlMs?: number;
  /** Hard cap on dedupe entries; oldest are dropped first. Default 5000. */
  dedupeMaxEntries?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export class JsonFileStore implements Store {
  readonly #statePath: string;
  readonly #auditPath: string;
  readonly #logger: Logger | undefined;
  readonly #dedupeTtlMs: number;
  readonly #dedupeMaxEntries: number;
  readonly #now: () => number;
  readonly #queue = new KeyedQueue();

  #state: PersistedState = emptyState();
  #initialised = false;
  #closed = false;
  #queuedFlush: Promise<void> | null = null;

  constructor(opts: JsonFileStoreOptions = {}) {
    this.#statePath = opts.statePath ?? defaultStatePath();
    this.#auditPath = opts.auditPath ?? defaultAuditPath();
    this.#logger = opts.logger;
    this.#dedupeTtlMs = opts.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;
    this.#dedupeMaxEntries = opts.dedupeMaxEntries ?? DEFAULT_DEDUPE_MAX_ENTRIES;
    this.#now = opts.now ?? (() => Date.now());
  }

  async init(): Promise<void> {
    if (this.#initialised) return;
    await fs.mkdir(path.dirname(this.#statePath), { recursive: true, mode: DIR_MODE });
    await fs.mkdir(path.dirname(this.#auditPath), { recursive: true, mode: DIR_MODE });

    let text: string | undefined;
    try {
      text = await fs.readFile(this.#statePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.#logger?.warn({ err, path: this.#statePath }, 'could not read store state');
      }
    }

    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text) as Partial<PersistedState>;
        if (typeof parsed !== 'object' || parsed === null) throw new Error('state is not an object');
        this.#state = {
          version: STATE_VERSION,
          sessions: parsed.sessions ?? {},
          seen: parsed.seen ?? {},
          rate: parsed.rate ?? {},
        };
      } catch (err) {
        const backup = `${this.#statePath}.corrupt-${Date.now()}`;
        this.#logger?.error(
          { err, path: this.#statePath, backup },
          'store state is corrupt; moving it aside and starting empty',
        );
        await fs.rename(this.#statePath, backup).catch(() => undefined);
        this.#state = emptyState();
      }
    }

    this.#pruneSeen();
    this.#initialised = true;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue.drain();
  }

  // --- sessions -----------------------------------------------------------

  async getSession(conversationId: string): Promise<SessionRecord | undefined> {
    this.#assertReady();
    const record = this.#state.sessions[conversationId];
    return record ? { ...record } : undefined;
  }

  async saveSession(
    conversationId: string,
    sessionId: string,
    meta: SessionMeta = {},
  ): Promise<SessionRecord> {
    this.#assertReady();
    const now = this.#now();
    const existing = this.#state.sessions[conversationId];
    const record: SessionRecord = {
      conversationId,
      sessionId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      turns: (existing?.turns ?? 0) + 1,
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : existing?.cwd !== undefined ? { cwd: existing.cwd } : {}),
    };
    this.#state.sessions[conversationId] = record;
    await this.#flush();
    return { ...record };
  }

  async clearSession(conversationId: string): Promise<void> {
    this.#assertReady();
    if (this.#state.sessions[conversationId] === undefined) return;
    delete this.#state.sessions[conversationId];
    await this.#flush();
  }

  async listSessions(): Promise<SessionRecord[]> {
    this.#assertReady();
    return Object.values(this.#state.sessions).map((r) => ({ ...r }));
  }

  // --- dedupe -------------------------------------------------------------

  async seen(messageId: string): Promise<boolean> {
    this.#assertReady();
    const already = Object.prototype.hasOwnProperty.call(this.#state.seen, messageId);
    if (already) return true;
    this.#state.seen[messageId] = this.#now();
    this.#pruneSeen();
    await this.#flush();
    return false;
  }

  #pruneSeen(): void {
    const now = this.#now();
    const entries = Object.entries(this.#state.seen);
    const cutoff = now - this.#dedupeTtlMs;

    let live = entries.filter(([, ts]) => ts >= cutoff);
    if (live.length > this.#dedupeMaxEntries) {
      live.sort((a, b) => a[1] - b[1]);
      live = live.slice(live.length - this.#dedupeMaxEntries);
    }
    if (live.length !== entries.length) {
      this.#state.seen = Object.fromEntries(live);
    }
  }

  // --- rate limits --------------------------------------------------------

  async consumeRateLimit(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    this.#assertReady();
    const record = this.#rollWindows(key);
    const decision = this.#decide(record, policy);
    if (!decision.allowed) return decision;

    record.minuteCount += 1;
    record.dayCount += 1;
    this.#state.rate[key] = record;
    await this.#flush();
    return this.#decide(record, policy, /* afterConsume */ true);
  }

  async checkRateLimit(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    this.#assertReady();
    return this.#decide(this.#rollWindows(key), policy);
  }

  #rollWindows(key: string): RateRecord {
    const now = this.#now();
    const minuteStart = startOfMinute(now);
    const dayStart = startOfLocalDay(now);
    const existing = this.#state.rate[key];
    if (!existing) return { minuteStart, minuteCount: 0, dayStart, dayCount: 0 };

    const record: RateRecord = { ...existing };
    if (record.minuteStart !== minuteStart) {
      record.minuteStart = minuteStart;
      record.minuteCount = 0;
    }
    if (record.dayStart !== dayStart) {
      record.dayStart = dayStart;
      record.dayCount = 0;
    }
    return record;
  }

  #decide(record: RateRecord, policy: RateLimitPolicy, afterConsume = false): RateLimitDecision {
    const now = this.#now();
    const remainingMinute = Math.max(0, policy.perMinute - record.minuteCount);
    const remainingDay = Math.max(0, policy.perDay - record.dayCount);

    if (afterConsume) {
      return { allowed: true, remainingMinute, remainingDay };
    }
    if (remainingDay <= 0) {
      return {
        allowed: false,
        scope: 'day',
        retryAfterMs: Math.max(0, nextLocalDay(now) - now),
        remainingMinute,
        remainingDay,
      };
    }
    if (remainingMinute <= 0) {
      return {
        allowed: false,
        scope: 'minute',
        retryAfterMs: Math.max(0, record.minuteStart + 60_000 - now),
        remainingMinute,
        remainingDay,
      };
    }
    return { allowed: true, remainingMinute, remainingDay };
  }

  // --- audit --------------------------------------------------------------

  async audit(event: AuditEvent): Promise<void> {
    const line = `${JSON.stringify({ ts: this.#now(), ...event })}\n`;
    try {
      await this.#queue.run(AUDIT_KEY, () =>
        fs.appendFile(this.#auditPath, line, { encoding: 'utf8', mode: FILE_MODE }),
      );
    } catch (err) {
      // Auditing must never take the daemon down.
      this.#logger?.error({ err, path: this.#auditPath }, 'failed to append audit event');
    }
  }

  // --- persistence --------------------------------------------------------

  #assertReady(): void {
    if (!this.#initialised) {
      throw new Error('JsonFileStore.init() must be awaited before use');
    }
  }

  /**
   * Persist current state. Coalescing: while a write is queued-but-not-started,
   * additional callers join it; the flag is cleared at the top of the write body
   * (before the synchronous snapshot), so any mutation made after that point
   * gets its own write instead of being silently dropped.
   */
  async #flush(): Promise<void> {
    if (this.#queuedFlush) {
      await this.#queuedFlush;
      return;
    }
    const run = this.#queue.run(WRITE_KEY, async () => {
      this.#queuedFlush = null;
      const snapshot = JSON.stringify(this.#state, null, 2);
      await this.#writeAtomic(snapshot);
    });
    this.#queuedFlush = run;
    await run;
  }

  async #writeAtomic(contents: string): Promise<void> {
    const dir = path.dirname(this.#statePath);
    const tmp = path.join(dir, `.${path.basename(this.#statePath)}.${process.pid}.${randomUUID()}.tmp`);

    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(tmp, 'w', FILE_MODE);
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(tmp, this.#statePath);
    } catch (err) {
      if (handle) await handle.close().catch(() => undefined);
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      this.#logger?.error({ err, path: this.#statePath }, 'failed to persist store state');
      throw err;
    }
  }
}

export function createJsonFileStore(opts: JsonFileStoreOptions = {}): Store {
  return new JsonFileStore(opts);
}
