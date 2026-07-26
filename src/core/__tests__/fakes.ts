/**
 * Test doubles for the core pipeline.
 *
 * Lives in `__tests__/` so it is typechecked but excluded from the build and
 * never collected as a test file. Nothing here touches the network, the disk,
 * a real `claude` binary or a real clock — a full router test runs in
 * milliseconds and can be run a thousand times without risking anything.
 */
import type { AgentEvent, AgentRequest, AgentRunner } from '../../agent/AgentRunner.js';
import type { Channel, ChannelCapabilities } from '../../channels/Channel.js';
import { registerBuiltinCommands } from '../../commands/builtin/index.js';
import type { AgentInfo, CommandHost, CommandRegistry, RunSummary } from '../../commands/types.js';
import { RuntimeAllowlist } from '../../config/allowlist.js';
import { parseConfig } from '../../config/load.js';
import type { Config, ConfigInput, ContactConfig } from '../../config/schema.js';
import type { ProjectEntry, ProjectIndex, ProjectIndexService } from '../../projectindex/types.js';
import { emptyIndex } from '../../projectindex/types.js';
import type { Scheduler, TimerHandle } from '../../safety/delay.js';
import { Pacer } from '../../safety/pacer.js';
import type {
  AuditEvent,
  RateLimitDecision,
  RateLimitPolicy,
  SessionMeta,
  SessionRecord,
  Store,
} from '../../store/Store.js';
import type { ChannelStatus, InboundMessage, OutboundMessage } from '../../types/message.js';
import { createLogger, type Logger } from '../../util/logger.js';
import { Semaphore } from '../../util/queue.js';
import { MemoryDeferredQueue, type DeferredQueue } from '../deferred.js';
import { buildPipeline } from '../middleware/index.js';
import { Router } from '../Router.js';
import { RunRegistry } from '../runs.js';
import type { CoreServices, Outcome } from '../types.js';

export const silentLogger: Logger = createLogger({ level: 'silent', pretty: false });

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface RateRecord {
  minuteStart: number;
  minuteCount: number;
  dayStart: number;
  dayCount: number;
}

/** In-memory `Store` with the same window semantics as the JSON one. */
export class MemoryStore implements Store {
  readonly sessions = new Map<string, SessionRecord>();
  readonly seenIds = new Set<string>();
  readonly rate = new Map<string, RateRecord>();
  readonly audits: AuditEvent[] = [];
  closed = false;
  now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  async init(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
  }

  async getSession(conversationId: string): Promise<SessionRecord | undefined> {
    const record = this.sessions.get(conversationId);
    return record ? { ...record } : undefined;
  }

  async saveSession(conversationId: string, sessionId: string, meta: SessionMeta = {}): Promise<SessionRecord> {
    const existing = this.sessions.get(conversationId);
    const now = this.now();
    const record: SessionRecord = {
      conversationId,
      sessionId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      turns: (existing?.turns ?? 0) + 1,
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : existing?.cwd !== undefined ? { cwd: existing.cwd } : {}),
    };
    this.sessions.set(conversationId, record);
    return { ...record };
  }

  async clearSession(conversationId: string): Promise<void> {
    this.sessions.delete(conversationId);
  }

  async listSessions(): Promise<SessionRecord[]> {
    return [...this.sessions.values()].map((r) => ({ ...r }));
  }

  async seen(messageId: string): Promise<boolean> {
    if (this.seenIds.has(messageId)) return true;
    this.seenIds.add(messageId);
    return false;
  }

  #roll(key: string): RateRecord {
    const now = this.now();
    const minuteStart = Math.floor(now / 60_000) * 60_000;
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    const dayStart = day.getTime();
    const existing = this.rate.get(key);
    if (!existing) return { minuteStart, minuteCount: 0, dayStart, dayCount: 0 };
    const record = { ...existing };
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
    const remainingMinute = Math.max(0, policy.perMinute - record.minuteCount);
    const remainingDay = Math.max(0, policy.perDay - record.dayCount);
    // Mirrors JsonFileStore: a successful consume always reports `allowed`,
    // even when it was the last unit in the window.
    if (afterConsume) return { allowed: true, remainingMinute, remainingDay };
    if (remainingDay <= 0) {
      return { allowed: false, scope: 'day', retryAfterMs: 3600_000, remainingMinute, remainingDay };
    }
    if (remainingMinute <= 0) {
      return { allowed: false, scope: 'minute', retryAfterMs: 30_000, remainingMinute, remainingDay };
    }
    return { allowed: true, remainingMinute, remainingDay };
  }

  async consumeRateLimit(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    const record = this.#roll(key);
    const decision = this.#decide(record, policy);
    if (!decision.allowed) return decision;
    record.minuteCount += 1;
    record.dayCount += 1;
    this.rate.set(key, record);
    return this.#decide(record, policy, true);
  }

  async checkRateLimit(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    return this.#decide(this.#roll(key), policy);
  }

  async audit(event: AuditEvent): Promise<void> {
    this.audits.push({ ts: this.now(), ...event });
  }

  /** Audit kinds in order — the assertion surface for "what did the pipeline do?". */
  kinds(): string[] {
    return this.audits.map((a) => a.kind);
  }
}

// ---------------------------------------------------------------------------
// Channel
// ---------------------------------------------------------------------------

export interface FakeChannelOptions {
  name?: string;
  capabilities?: Partial<ChannelCapabilities>;
  conversationId?: string;
  senderId?: string;
}

export class FakeChannel implements Channel {
  readonly name: string;
  readonly capabilities: ChannelCapabilities;
  readonly sent: OutboundMessage[] = [];
  readonly typingCalls: boolean[] = [];
  readonly reads: string[] = [];
  readonly statuses: ChannelStatus[] = [];
  started = false;
  stopped = false;
  /** Set to make `send` reject, for delivery-failure tests. */
  failSend: Error | undefined;

  #messageHandlers: Array<(m: InboundMessage) => void> = [];
  #statusHandlers: Array<(s: ChannelStatus) => void> = [];
  #seq = 0;
  #conversationId: string;
  #senderId: string;

  constructor(opts: FakeChannelOptions = {}) {
    this.name = opts.name ?? 'fake';
    this.#conversationId = opts.conversationId ?? 'chat-1';
    this.#senderId = opts.senderId ?? 'fake:owner';
    this.capabilities = {
      typing: true,
      readReceipts: true,
      quotedReplies: true,
      markdown: 'none',
      maxMessageLength: 400,
      ...opts.capabilities,
    };
  }

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async send(msg: OutboundMessage): Promise<void> {
    if (this.failSend) throw this.failSend;
    this.sent.push(msg);
  }

  async setTyping(_conversationId: string, on: boolean): Promise<void> {
    this.typingCalls.push(on);
  }

  async markRead(msg: InboundMessage): Promise<void> {
    this.reads.push(msg.messageId);
  }

  onMessage(handler: (m: InboundMessage) => void): void {
    this.#messageHandlers.push(handler);
  }

  onStatus(handler: (s: ChannelStatus) => void): void {
    this.#statusHandlers.push(handler);
  }

  /** Build (but do not deliver) an inbound message. */
  message(text: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
    this.#seq += 1;
    return {
      channel: this.name,
      conversationId: this.#conversationId,
      senderId: this.#senderId,
      text,
      isGroup: false,
      messageId: `m-${this.#seq}`,
      timestamp: Date.now(),
      raw: null,
      ...overrides,
    };
  }

  /** Deliver a message to whatever is listening (the router). */
  emit(message: InboundMessage): void {
    for (const handler of this.#messageHandlers) handler(message);
  }

  emitStatus(status: ChannelStatus): void {
    this.statuses.push(status);
    for (const handler of this.#statusHandlers) handler(status);
  }

  /** Text of everything sent, in order. */
  texts(): string[] {
    return this.sent.map((m) => m.text);
  }
}

// ---------------------------------------------------------------------------
// Agent runner
// ---------------------------------------------------------------------------

export interface FakeRunnerOptions {
  /** Events to emit. Defaults to a session + done. */
  events?: (req: AgentRequest) => AgentEvent[];
  /** When set, `run` waits on this before emitting `done`. */
  gate?: boolean;
}

export class FakeRunner implements AgentRunner {
  readonly name = 'fake';
  readonly requests: AgentRequest[] = [];
  /** Number of runs currently inside `run()` — used to assert serialisation. */
  concurrent = 0;
  maxConcurrent = 0;
  /** How many runs have entered `run()` so far. */
  starts = 0;
  events: (req: AgentRequest) => AgentEvent[];

  readonly #gate: boolean;
  /** One resolver per gated run that is currently waiting. */
  readonly #releases: Array<() => void> = [];
  readonly #startWaiters: Array<{ n: number; resolve: () => void }> = [];

  constructor(opts: FakeRunnerOptions = {}) {
    this.#gate = opts.gate ?? false;
    this.events =
      opts.events ??
      ((req): AgentEvent[] => [
        { type: 'session', sessionId: req.sessionId ?? 'session-1' },
        { type: 'done', text: `answer to: ${req.prompt}`, sessionId: req.sessionId ?? 'session-1' },
      ]);
  }

  /** Resolve once at least `n` runs have started (default: one more than now). */
  started(n = this.starts + 1): Promise<void> {
    if (this.starts >= n) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#startWaiters.push({ n, resolve });
    });
  }

  /** Let the oldest gated run finish. */
  release(): void {
    this.#releases.shift()?.();
  }

  /** Let every gated run finish. */
  releaseAll(): void {
    while (this.#releases.length > 0) this.release();
  }

  #noteStart(): void {
    this.starts += 1;
    for (const waiter of [...this.#startWaiters]) {
      if (this.starts >= waiter.n) {
        this.#startWaiters.splice(this.#startWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  }

  async *run(req: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.requests.push(req);
    this.concurrent += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    try {
      const events = this.events(req);
      // Everything before `done` is emitted immediately; the gate sits just
      // before the terminal event, which is where a real run spends its time.
      for (const event of events) {
        if (event.type === 'done' && this.#gate) {
          await new Promise<void>((resolve) => {
            this.#releases.push(resolve);
            if (signal.aborted) {
              resolve();
            } else {
              signal.addEventListener('abort', () => resolve(), { once: true });
            }
            this.#noteStart();
          });
          if (signal.aborted) {
            yield { type: 'error', message: 'aborted by signal', retryable: false };
            return;
          }
        }
        yield event;
      }
      if (!this.#gate) this.#noteStart();
    } finally {
      this.concurrent -= 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Scheduler / sleep
// ---------------------------------------------------------------------------

export interface FakeTimer {
  ms: number;
  fn: () => void;
  cleared: boolean;
}

export class FakeScheduler implements Scheduler {
  readonly timers: FakeTimer[] = [];

  setTimer(ms: number, fn: () => void): TimerHandle {
    const timer: FakeTimer = { ms, fn, cleared: false };
    this.timers.push(timer);
    return timer;
  }

  clearTimer(handle: TimerHandle): void {
    if (handle && typeof handle === 'object') (handle as FakeTimer).cleared = true;
  }

  /** Fire every live timer whose delay is <= `ms`. */
  advance(ms: number): void {
    for (const timer of [...this.timers]) {
      if (!timer.cleared && timer.ms <= ms) {
        timer.cleared = true;
        timer.fn();
      }
    }
  }

  live(): FakeTimer[] {
    return this.timers.filter((t) => !t.cleared);
  }
}

// ---------------------------------------------------------------------------
// Project index
// ---------------------------------------------------------------------------

export class FakeIndex implements ProjectIndexService {
  digest: string;
  entries: ProjectEntry[];
  refreshes = 0;
  /**
   * The roots the last `projectsFor` / `digestFor` was asked for.
   *
   * Recorded because "which roots did the caller pass?" is the whole question
   * for `/projects` and the project digest since ADR-036: a guest must be asked
   * about their own roots, not the owner's union.
   */
  lastProjectsRoots: string[] | undefined;
  lastDigestRoots: string[] | undefined;

  constructor(digest = '', entries: ProjectEntry[] = []) {
    this.digest = digest;
    this.entries = entries;
  }

  async get(): Promise<ProjectIndex> {
    return { ...emptyIndex([]), projects: this.entries };
  }

  async refresh(): Promise<ProjectIndex> {
    this.refreshes += 1;
    return await this.get();
  }

  async projectsFor(roots: string[]): Promise<ProjectEntry[]> {
    this.lastProjectsRoots = [...roots];
    return this.entries;
  }

  async digestFor(roots: string[]): Promise<string> {
    this.lastDigestRoots = [...roots];
    return this.digest;
  }

  async ageMs(): Promise<number | undefined> {
    return 1000;
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export const OWNER_ID = 'fake:owner';
export const FRIEND_ID = 'fake:friend';
export const STRANGER_ID = 'fake:stranger';

export function makeConfig(overrides: Partial<ConfigInput> = {}): Config {
  const base: ConfigInput = {
    channels: { fake: { enabled: true } },
    agent: { runner: 'fake', binary: 'true', model: 'sonnet', maxConcurrent: 2, timeoutMs: 60_000 },
    defaults: {
      rateLimit: { perMinute: 5, perDay: 50 },
      quietHours: { enabled: false, startHour: 1, endHour: 7 },
    },
    safety: {
      minReplyDelayMs: 100,
      maxReplyDelayMs: 100,
      minChunkDelayMs: 50,
      maxChunkDelayMs: 50,
      globalDailyCap: 100,
    },
    contacts: [
      { id: OWNER_ID, name: 'Owner', role: 'owner', roots: [process.cwd()] },
      { id: FRIEND_ID, name: 'Friend', role: 'trusted', roots: [process.cwd()] },
    ],
    ...overrides,
  };
  return parseConfig(base);
}

export interface Harness {
  config: Config;
  store: MemoryStore;
  channel: FakeChannel;
  runner: FakeRunner;
  router: Router;
  services: CoreServices;
  commands: CommandRegistry;
  index: FakeIndex;
  scheduler: FakeScheduler;
  deferred: DeferredQueue;
  /** The live allowlist behind `/allow`, `/deny` and `/who`. */
  allowlist: RuntimeAllowlist;
  /** Every overlay write, so a test can assert what was persisted. */
  overlayWrites: ContactConfig[][];
  /** Every sleep the pacer asked for, in order. */
  sleeps: number[];
  now: () => number;
  setNow(ms: number): void;
  /** Send a message through the router and wait for the outcome. */
  send(text: string, overrides?: Partial<InboundMessage>): Promise<Outcome>;
  /** Deliver without awaiting (for concurrency tests). */
  fire(text: string, overrides?: Partial<InboundMessage>): Promise<Outcome>;
}

export interface HarnessOptions {
  config?: Config;
  runner?: FakeRunner;
  channel?: FakeChannel;
  index?: FakeIndex;
  commands?: CommandRegistry;
  nudgeAfterMs?: number;
  maxQueueDepth?: number;
  now?: number;
}

export function makeHarness(opts: HarnessOptions = {}): Harness {
  const config = opts.config ?? makeConfig();
  let clock = opts.now ?? Date.parse('2026-07-26T12:00:00Z');
  const now = (): number => clock;

  const store = new MemoryStore(now);
  const channel = opts.channel ?? new FakeChannel();
  const runner = opts.runner ?? new FakeRunner();
  const index = opts.index ?? new FakeIndex();
  const commands = opts.commands ?? registerBuiltinCommands();
  const scheduler = new FakeScheduler();
  const deferred = new MemoryDeferredQueue(now);
  const runs = new RunRegistry(now);
  const sleeps: number[] = [];

  // The real `RuntimeAllowlist`, with the disk swapped for an array: `/allow`
  // and `/deny` tests exercise the actual merge, validation and "config wins"
  // rules rather than a stub that agrees with them by construction.
  const overlayWrites: ContactConfig[][] = [];
  const allowlist = new RuntimeAllowlist({
    config,
    logger: silentLogger,
    file: '/tmp/cctalk-test-allowlist.json',
    read: async () => [],
    persist: async (contacts) => {
      overlayWrites.push(contacts.map((c) => ({ ...c })));
    },
  });

  const pacer = new Pacer({
    safety: config.safety,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  });

  const host: CommandHost = {
    uptimeMs: () => 12_345,
    abortRun: (key, reason) => runs.abort(key, reason),
    activeRuns: (): RunSummary[] => runs.list(),
    // The roots are forwarded, exactly as the real host does: `/projects` and
    // `/reindex` must see this contact's own roots, not a daemon-wide list.
    projects: (roots) => index.projectsFor(roots),
    reindex: async (roots) => {
      await index.refresh();
      return await index.projectsFor(roots);
    },
    indexAgeMs: () => index.ageMs(),
    agentInfo: (): AgentInfo => ({
      runner: config.agent.runner,
      model: config.agent.model,
      policy: config.defaults.policy,
      maxConcurrent: config.agent.maxConcurrent,
      timeoutMs: config.agent.timeoutMs,
    }),
    allowlist,
  };

  const services: CoreServices = {
    commands,
    runner,
    index,
    runs,
    pacer,
    host,
    deferred,
    semaphore: new Semaphore(config.agent.maxConcurrent),
    scheduler,
    nudgeAfterMs: opts.nudgeAfterMs ?? 25_000,
    typingRefreshMs: 7000,
  };

  const router = new Router({
    config,
    store,
    logger: silentLogger,
    pipeline: buildPipeline(),
    services,
    pacer,
    now,
    ...(opts.maxQueueDepth !== undefined ? { maxQueueDepth: opts.maxQueueDepth } : {}),
  });
  router.attach(channel);

  return {
    config,
    store,
    channel,
    runner,
    router,
    services,
    commands,
    index,
    scheduler,
    deferred,
    allowlist,
    overlayWrites,
    sleeps,
    now,
    setNow: (ms: number) => {
      clock = ms;
    },
    send: (text, overrides) => router.accept(channel, channel.message(text, overrides)),
    fire: (text, overrides) => router.accept(channel, channel.message(text, overrides)),
  };
}
