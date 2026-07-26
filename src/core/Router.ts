import type { Channel } from '../channels/Channel.js';
import { resolveContact } from '../config/resolve.js';
import type { Config } from '../config/schema.js';
import type { Pacer } from '../safety/pacer.js';
import type { Store } from '../store/Store.js';
import type { ChannelStatus, InboundMessage } from '../types/message.js';
import type { Logger } from '../util/logger.js';
import { KeyedQueue, QueueOverflowError } from '../util/queue.js';
import { ChannelDeliverer } from './deliver.js';
import { REPLAY_FLAG } from './middleware/shared.js';
import { runPipeline } from './pipeline.js';
import { sessionKeyFor } from './session.js';
import type { CoreServices, Outcome, Pipeline, PipelineContext } from './types.js';

/**
 * The Router — channels in, pipeline out.
 *
 * Two invariants it exists to provide:
 *
 * 1. **One message at a time per conversation.** Every message runs inside
 *    `KeyedQueue.run(sessionKey, ...)`. Beyond keeping a chat's turns in order,
 *    this is what makes session resumption safe: two runs resuming the same
 *    Claude `session_id` concurrently would interleave into one transcript and
 *    corrupt the conversation for good (ADR-004). The queue key and the session
 *    key are deliberately the same string.
 *
 * 2. **A bounded number of agent runs globally.** `agent.maxConcurrent` is a
 *    `Semaphore` held by the agent stage (not here), so cheap stages — `/status`,
 *    `/stop`, a rate-limit refusal — stay instant while two heavy runs are busy.
 *    Since ADR-036 this bound does real work again: only owner chats collapse
 *    onto one key, so a guest's question and an owner's can be in flight at the
 *    same time and the semaphore is what caps how many.
 *
 * Immediate commands (`/stop`) bypass the queue on purpose: queued behind the
 * run they cancel, they would be useless.
 */

export interface RouterOptions {
  config: Config;
  store: Store;
  logger: Logger;
  pipeline: Pipeline;
  services: CoreServices;
  pacer: Pacer;
  now?: () => number;
  /** Queued + running messages allowed per conversation. Default 5. */
  maxQueueDepth?: number;
}

export const DEFAULT_MAX_QUEUE_DEPTH = 5;

export class Router {
  readonly #config: Config;
  readonly #store: Store;
  readonly #logger: Logger;
  readonly #pipeline: Pipeline;
  readonly #services: CoreServices;
  readonly #pacer: Pacer;
  readonly #now: () => number;
  readonly #queue: KeyedQueue;
  readonly #channels = new Map<string, Channel>();
  /**
   * Every message accepted from a channel, tracked from the moment it arrives —
   * including the part *before* it reaches the keyed queue, and the
   * immediate lane, which never enters the queue at all. Shutdown drains this,
   * so a message that arrived microseconds before SIGINT is still answered.
   */
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #shutdown = new AbortController();
  #paused = false;

  constructor(opts: RouterOptions) {
    this.#config = opts.config;
    this.#store = opts.store;
    this.#logger = opts.logger;
    this.#pipeline = opts.pipeline;
    this.#services = opts.services;
    this.#pacer = opts.pacer;
    this.#now = opts.now ?? (() => Date.now());
    this.#queue = new KeyedQueue({ maxQueueDepth: opts.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH });
  }

  get channels(): Channel[] {
    return [...this.#channels.values()];
  }

  /** Subscribe to a channel's messages and lifecycle. Call before `channel.start()`. */
  attach(channel: Channel): void {
    this.#channels.set(channel.name, channel);
    channel.onMessage((message) => {
      // Channel handlers must never throw and never block the socket.
      const job = this.accept(channel, message).catch((err: unknown) => {
        this.#logger.error({ err, channel: channel.name }, 'router failed to accept a message');
      });
      this.#inflight.add(job);
      void job.finally(() => this.#inflight.delete(job));
    });
    channel.onStatus((status) => this.#onStatus(channel, status));
  }

  #onStatus(channel: Channel, status: ChannelStatus): void {
    const log = this.#logger.child({ channel: channel.name });
    switch (status.kind) {
      case 'qr':
        log.warn('channel needs pairing — run the channel login command');
        break;
      case 'connecting':
        log.info('connecting');
        break;
      case 'connected':
        log.info({ selfId: status.selfId }, 'connected');
        break;
      case 'disconnected':
        log.warn({ reason: status.reason, willReconnect: status.willReconnect }, 'disconnected');
        break;
      case 'logged_out':
        log.error({ reason: status.reason }, 'logged out — deliberate re-login required');
        break;
      case 'fatal':
        log.error({ error: status.error }, 'channel fatal error');
        break;
    }
    void this.#store.audit({ kind: `channel_${status.kind}`, channel: channel.name });
  }

  /**
   * Entry point for one inbound message. Resolves when the message has been
   * fully handled, so tests can await it; channels do not.
   */
  async accept(channel: Channel, message: InboundMessage, opts: { replay?: boolean } = {}): Promise<Outcome> {
    if (this.#paused) {
      await this.#store.audit({
        kind: 'ignored',
        channel: message.channel,
        conversationId: message.conversationId,
        senderId: message.senderId,
        messageId: message.messageId,
        detail: { reason: 'shutting down' },
      });
      return { status: 'drop', stage: 'router', reason: 'shutting down' };
    }

    await this.#store.audit({
      kind: 'inbound',
      channel: message.channel,
      conversationId: message.conversationId,
      senderId: message.senderId,
      messageId: message.messageId,
      detail: { chars: message.text.length, isGroup: message.isGroup, replay: opts.replay ?? false },
    });

    // The queue lane *is* the session key (ADR-019). Under
    // `session.scope: "global"` that is one constant for every *owner* chat,
    // which serialises them against the one session they share; everyone else
    // keeps a per-chat key and therefore their own lane (ADR-036).
    //
    // Resolving the contact here is not a duplicate of the allowlist stage's
    // decision — the key has to exist before the pipeline runs, and the stage
    // is still the one that decides whether the message is answered at all. An
    // unknown sender resolves to `undefined` and gets the narrower per-chat key
    // on the way to being dropped.
    const sender = resolveContact(this.#config, message.senderId);
    const key = sessionKeyFor(
      this.#config.session.scope,
      message.channel,
      message.conversationId,
      sender?.role,
    );
    const immediate = this.#services.commands.match(message.text)?.immediate === true;

    if (immediate) {
      const job = this.#process(channel, message, key, opts);
      this.#inflight.add(job);
      try {
        return await job;
      } finally {
        this.#inflight.delete(job);
      }
    }

    try {
      return await this.#queue.run(key, () => this.#process(channel, message, key, opts));
    } catch (err) {
      if (err instanceof QueueOverflowError) {
        // Deliberately silent: someone hammering send would otherwise get one
        // "I'm busy" per message, which is the traffic pattern we avoid.
        this.#logger.warn({ key, depth: err.depth }, 'conversation queue full; dropping message');
        await this.#store.audit({
          kind: 'ignored',
          channel: message.channel,
          conversationId: message.conversationId,
          senderId: message.senderId,
          messageId: message.messageId,
          detail: { reason: 'conversation queue full', depth: err.depth },
        });
        return { status: 'drop', stage: 'router', reason: 'conversation queue full' };
      }
      throw err;
    }
  }

  async #process(
    channel: Channel,
    message: InboundMessage,
    key: string,
    opts: { replay?: boolean },
  ): Promise<Outcome> {
    const controller = new AbortController();
    const onShutdown = (): void => controller.abort('daemon shutting down');
    if (this.#shutdown.signal.aborted) controller.abort('daemon shutting down');
    else this.#shutdown.signal.addEventListener('abort', onShutdown, { once: true });

    const logger = this.#logger.child({
      channel: message.channel,
      conversationId: message.conversationId,
    });

    const ctx: PipelineContext = {
      message,
      channel,
      config: this.#config,
      store: this.#store,
      logger,
      services: this.#services,
      deliver: new ChannelDeliverer({
        channel,
        message,
        pacer: this.#pacer,
        store: this.#store,
        logger,
        signal: controller.signal,
      }),
      signal: controller.signal,
      now: this.#now,
      sessionKey: key,
      systemPromptParts: [],
      state: new Map<string, unknown>(opts.replay ? [[REPLAY_FLAG, true]] : []),
    };

    // Read receipt: a transport courtesy for people we actually talk to. The
    // authoritative allowlist decision is still the allowlist stage; this only
    // avoids sending read receipts to strangers (which would reveal presence).
    if (channel.capabilities.readReceipts && channel.markRead) {
      if (resolveContact(this.#config, message.senderId)) {
        void channel.markRead(message).catch(() => undefined);
      }
    }

    try {
      return await runPipeline(this.#pipeline, ctx);
    } finally {
      this.#shutdown.signal.removeEventListener('abort', onShutdown);
    }
  }

  /**
   * Run `fn` in the same serial lane a message for `key` would use.
   *
   * The one caller is boot-time session priming (`session.scope: "global"`),
   * which must not race a message that arrives while it is still creating the
   * shared session — two concurrent `claude` processes minting sessions for one
   * key is exactly what the lane exists to prevent.
   */
  async runInLane<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return await this.#queue.run(key, fn);
  }

  /**
   * Replay everything parked by quiet hours. Called by the daemon's ticker once
   * the window closes; returns the number of messages released.
   */
  async releaseDeferred(): Promise<number> {
    const messages = await this.#services.deferred.drain();
    let released = 0;
    for (const message of messages) {
      const channel = this.#channels.get(message.channel);
      if (!channel) {
        this.#logger.warn({ channel: message.channel }, 'deferred message for an unknown channel; dropping');
        continue;
      }
      released += 1;
      await this.accept(channel, message, { replay: true });
    }
    if (released > 0) this.#logger.info({ released }, 'released deferred messages');
    return released;
  }

  /** Stop accepting new messages. In-flight work continues. */
  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** Queued + running messages across all conversations. */
  pending(): number {
    return Math.max(this.#queue.pending(), this.#inflight.size);
  }

  /**
   * Wait for in-flight work. Resolves `true` if everything finished, `false` on
   * timeout — the caller then decides whether to abort (shutdown does).
   */
  async drain(timeoutMs = 15_000): Promise<boolean> {
    // Two rounds: an accept that has not reached the queue yet is in #inflight
    // only, and draining it can then put work into the queue.
    const work = (async (): Promise<boolean> => {
      for (let round = 0; round < 3; round += 1) {
        await Promise.allSettled([...this.#inflight]);
        await this.#queue.drain();
        if (this.#inflight.size === 0 && this.#queue.pending() === 0) break;
      }
      return true;
    })();
    if (timeoutMs <= 0) return await work;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Abort every in-flight run and message. Used when `drain()` times out. */
  abortAll(reason = 'shutdown'): void {
    this.#services.runs.abortAll(reason);
    this.#shutdown.abort(reason);
  }
}
