/**
 * The persistence port.
 *
 * Four concerns, one interface, deliberately narrow so a SQLite implementation
 * can drop in behind it without touching a single caller:
 *
 *  1. session mapping   conversationId -> agent sessionId (follow-ups work)
 *  2. dedupe            messageId -> already handled? (must survive restart)
 *  3. rate limiting     per-key minute/day counters
 *  4. audit             append-only JSONL trail of everything that happened
 *
 * Every method is async even where the JSON implementation could answer
 * synchronously — that is what keeps an out-of-process backend viable later.
 */

export interface SessionRecord {
  conversationId: string;
  /** Agent-side session id (for `claude --resume <id>`). Bridge-owned only. */
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  /** Number of completed turns recorded against this session. */
  turns: number;
  /** Working directory the session was started in; lets core reset on a roots change. */
  cwd?: string;
}

export interface SessionMeta {
  cwd?: string;
}

/** A minute/day budget. Use `Number.POSITIVE_INFINITY` to disable a dimension. */
export interface RateLimitPolicy {
  perMinute: number;
  perDay: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Which budget was exhausted, when `allowed` is false. */
  scope?: 'minute' | 'day';
  /** Milliseconds until the exhausted window rolls over. */
  retryAfterMs?: number;
  remainingMinute: number;
  remainingDay: number;
}

/**
 * One line of the audit log. `kind` is intentionally an open string so new
 * pipeline stages can add event types without editing this file.
 * Conventional kinds: 'inbound', 'ignored', 'denied', 'rate_limited',
 * 'agent_start', 'agent_done', 'agent_error', 'outbound', 'command'.
 */
export interface AuditEvent {
  /** Unix ms. Filled in by the store when omitted. */
  ts?: number;
  kind: string;
  channel?: string;
  conversationId?: string;
  senderId?: string;
  messageId?: string;
  sessionId?: string;
  /** Free-form extra fields. Never put secrets or full raw payloads here. */
  detail?: Record<string, unknown>;
}

export interface Store {
  /** Load state from disk / open the backend. Safe to call once at startup. */
  init(): Promise<void>;
  /** Flush pending writes and release resources. */
  close(): Promise<void>;

  // --- sessions -----------------------------------------------------------

  getSession(conversationId: string): Promise<SessionRecord | undefined>;
  /**
   * Create or update the mapping. Increments `turns` on every call, so call it
   * exactly once per completed agent turn.
   */
  saveSession(
    conversationId: string,
    sessionId: string,
    meta?: SessionMeta,
  ): Promise<SessionRecord>;
  clearSession(conversationId: string): Promise<void>;
  listSessions(): Promise<SessionRecord[]>;

  // --- dedupe -------------------------------------------------------------

  /**
   * Atomic check-and-record.
   *
   * Returns `true` if this `messageId` was **already** recorded (i.e. drop the
   * message), `false` the first time — and records it either way. One call, no
   * race. Retention is bounded by TTL and entry count, and persists across
   * restarts so a reconnect replay does not re-answer old messages.
   */
  seen(messageId: string): Promise<boolean>;

  // --- rate limits --------------------------------------------------------

  /** Consume one unit against `key` (a senderId, or 'global'). */
  consumeRateLimit(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision>;
  /** Same answer, consuming nothing. */
  checkRateLimit(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision>;

  // --- audit --------------------------------------------------------------

  /** Append one event to the audit log. Never throws on a full/locked disk — logs instead. */
  audit(event: AuditEvent): Promise<void>;
}
