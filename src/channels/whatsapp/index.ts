/**
 * The WhatsApp channel — Baileys, on the user's real personal number.
 *
 * =============================================================================
 * INVARIANT: THIS CHANNEL CANNOT INITIATE A CONVERSATION.
 * =============================================================================
 *
 * `send()` resolves its target JID **only** by looking a `conversationId` up in
 * a table populated by *inbound* messages (plus, across restarts, by an existing
 * session record in the `Store`). There is no code path — none — that turns a
 * phone number, a config value, or an `OutboundMessage` field into a JID. Ask it
 * to message somewhere it has never received from and it refuses, loudly, with a
 * `WhatsAppInitiationRefused`.
 *
 * This is structural, not a policy check, and it must stay that way. It is the
 * difference between "a bridge that answers me" and "an unofficial client that
 * cold-messages strangers" — the latter is what gets a personal number banned
 * (ADR-006), and it is the single behaviour WhatsApp's anti-automation systems
 * are best at spotting.
 *
 * The same rule covers presence: we do not send "typing…" to a chat we have
 * never received from either, because that is also unsolicited contact.
 *
 * =============================================================================
 * SECOND INVARIANT: OUR OWN MESSAGES MUST NOT LOOP.
 * =============================================================================
 *
 * Two kinds of `fromMe` message are real requests:
 *
 *   - anything in the user's own "Message yourself" chat (`config.selfChat`,
 *     default true) — the primary UX;
 *   - anything carrying the mention trigger (`deps.mention`, `@claude`) in ANY
 *     other chat: a DM with a friend, a group. That is how the owner asks a
 *     question from a conversation he is already in (ADR-031).
 *
 * Every other `fromMe` message stays dropped: the user texting a friend must
 * never trigger the bot, and — because the gate runs *before*
 * `#rememberConversation` — must never make that friend's chat repliable.
 *
 * But our *reply* is also `fromMe`, in that same chat, and nothing about its
 * content or addressing distinguishes it from the question. Answer your own
 * answer once and you answer it forever — unbounded outbound traffic on the
 * user's real personal number, which is exactly the ban risk of ADR-006. This
 * is now true of every chat the trigger can reach, not only the self-chat, and
 * a reply that happens to quote the trigger back ("type @claude to reach me")
 * would be the seed.
 *
 * Four independent defences, so that no single mistake can produce a loop:
 *
 *   1. every id we send is minted *before* the send and remembered, and an
 *      inbound carrying one is discarded (`#ownSentIds`) — checked for EVERY
 *      `fromMe` message, whatever chat it is in;
 *   2. a rate circuit breaker: on the send side for the self-chat, and on the
 *      inbound side for every accepted `fromMe` message, which refuses traffic
 *      and logs at error level;
 *   3. `fromMe` messages older than this process are ignored;
 *   4. Baileys re-emits our own sends as `type: 'append'`, which `#onUpsert`
 *      already drops — only `'notify'` is ever acted on.
 *
 * See ADR-029 and ADR-031. Do not weaken any of these because "the other one
 * covers it".
 *
 * Also never automated, deliberately and with no API surface to do it:
 * adding anyone to a group, posting a status/story, changing the profile,
 * writing to a broadcast list or a newsletter. `isConversationalChat()` drops
 * those JIDs on the way in and refuses them on the way out.
 *
 * =============================================================================
 *
 * What this channel is otherwise: a dumb transport. No allowlist check, no rate
 * limiting, no markdown rendering, no chunking, no agent calls — core does all
 * of that identically for every channel. Reply *delays* are core's job too; this
 * file must not defeat them, which is why the typing indicator is refreshed on a
 * timer instead of being sent once and left to expire.
 */

import path from 'node:path';

import makeWASocket, { fetchLatestBaileysVersion, generateMessageIDV2 } from 'baileys';
import type {
  AnyMessageContent,
  BaileysEventMap,
  Contact,
  MiscMessageGenerationOptions,
  UserFacingSocketConfig,
  WAMessage,
  WAMessageKey,
  WAPresence,
  WAVersion,
} from 'baileys';
import * as z from 'zod';

import { ChannelConfigSchema, MENTION_DISABLED, type MentionConfig } from '../../config/schema.js';
import type { ChannelStatus, InboundMessage, OutboundMessage } from '../../types/message.js';
import type { Logger } from '../../util/logger.js';
import { hasMention } from '../../util/mention.js';
import { expandHome } from '../../util/paths.js';
import type { Channel, ChannelCapabilities } from '../Channel.js';
import type { ChannelDeps, ChannelRegistration } from '../registry.js';
import { openAuthState, type AuthHandle } from './auth.js';
import { displayNameOf, extractMessage, timestampMs } from './extract.js';
import {
  conversationIdFor,
  isConversationalChat,
  isGroupChat,
  isSelfChatJid,
  normalizeJid,
  selfJidSet,
  selfSenderId,
  senderIdCandidates,
  senderJidsOf,
  toSenderId,
} from './jid.js';
import { acquireInstanceLock, type InstanceLock } from './lock.js';
import { backoffDelayMs, classifyDisconnect } from './reconnect.js';

export const CHANNEL_NAME = 'whatsapp';

/** `~`-expanding path string. Mirrors the one in `src/config/schema.ts`. */
const PathString = z.string().trim().min(1, 'must not be empty').transform(expandHome);

export const WhatsAppReconnectSchema = z.object({
  /** First backoff step. Doubles per attempt. */
  baseDelayMs: z.number().int().min(250).max(60_000).default(2000),
  /** Ceiling for a single backoff step. */
  maxDelayMs: z.number().int().min(1000).max(600_000).default(120_000),
  /** Consecutive failed attempts before giving up and emitting `fatal`. */
  maxAttempts: z.number().int().min(1).max(1000).default(12),
});

export const WhatsAppConfigSchema = ChannelConfigSchema.extend({
  /** Session material. Defaults to `<dataDir>/auth/whatsapp`. THIS IS A PASSWORD. */
  authDir: PathString.optional(),
  /**
   * Chunk size handed to core's chunker.
   *
   * WhatsApp's protocol limit is 65 536 characters, but a 65 kB wall of text is
   * unreadable on a phone *and* is bot-shaped behaviour. 4096 is a deliberate,
   * documented cap below the platform limit; raise it if you really want to.
   */
  maxMessageLength: z.number().int().min(256).max(65_536).default(4096),
  /** Send read receipts (blue ticks) for messages we act on. */
  markRead: z.boolean().default(true),
  /**
   * Mark the account "online" on connect. Default **false**: marking online
   * makes WhatsApp stop pushing notifications to the user's phone, which is a
   * surprising thing for a background daemon to do to a personal account.
   */
  markOnlineOnConnect: z.boolean().default(false),
  /**
   * Ask the phone for the full message history on pair. Default **false**: we
   * only answer live messages, and a full history sync is a large, unusual
   * request that costs nothing to skip.
   */
  syncFullHistory: z.boolean().default(false),
  /** How often to refresh a "typing…" indicator (WhatsApp expires it near 10 s). */
  typingRefreshMs: z.number().int().min(1000).max(60_000).default(8000),
  /** Name shown in WhatsApp → Settings → Linked Devices. */
  deviceName: z.string().trim().min(1).max(40).default('Chrome'),
  /**
   * Answer messages the user writes in their **own** "Message yourself" chat.
   *
   * Default **true**: this is the primary intended UX (open WhatsApp, tap your
   * own chat, ask a question about your projects). Those messages are
   * `fromMe: true`, so without this the bridge ignores its own owner entirely.
   *
   * In every *other* chat a `fromMe` message is dropped **unless it carries the
   * mention trigger** (`mention.trigger`, default `@claude` — ADR-031): the
   * user texting a friend from their phone must never trigger the bot, but
   * `@claude what does the router do?` typed in that same chat must. This
   * switch governs the self-chat only; set `mention.enabled: false` to turn the
   * trigger off. See ADR-029 for the loop defences.
   */
  selfChat: z.boolean().default(true),
  /**
   * Circuit breaker: the most replies the bridge will send into the self-chat
   * within `selfChatWindowMs` before it refuses to send any more.
   *
   * This is the backstop against a self-reply loop (our own reply is `fromMe`
   * in the same chat, so a hole in echo-detection would feed itself forever on
   * the user's real personal number). It is deliberately independent of the
   * id-tracking defence: one mistake must not be enough to produce a loop.
   *
   * Note this counts *chunks*, not turns — one very long answer split by core's
   * chunker into more than this many pieces will trip it. That trade is
   * intentional: a truncated answer is recoverable, a loop is not.
   */
  selfChatMaxRepliesPerWindow: z.number().int().min(1).max(100).default(5),
  /** Sliding window for `selfChatMaxRepliesPerWindow`. Sends age out of it. */
  selfChatWindowMs: z.number().int().min(1000).max(3_600_000).default(60_000),
  reconnect: WhatsAppReconnectSchema.prefault({}),
});

export type WhatsAppConfig = z.infer<typeof WhatsAppConfigSchema>;

/** Thrown when `send()` is asked to message somewhere we have never heard from. */
export class WhatsAppInitiationRefused extends Error {
  readonly conversationId: string;

  constructor(conversationId: string) {
    super(
      `refusing to send to "${conversationId}": this channel may only reply to conversations that ` +
        'have messaged it. There is no supported way to make cctalk message a new number.',
    );
    this.name = 'WhatsAppInitiationRefused';
    this.conversationId = conversationId;
  }
}

/** Thrown when `send()` is called before the socket exists. */
export class WhatsAppNotConnected extends Error {
  constructor() {
    super('whatsapp channel is not connected');
    this.name = 'WhatsAppNotConnected';
  }
}

/**
 * Thrown when the self-chat reply-rate circuit breaker trips.
 *
 * This means the bridge was about to send more messages into the user's own
 * chat than a human conversation could plausibly need — the signature of a
 * self-reply loop. Treat it as a serious bug report, not a transient failure:
 * **do not retry it**, and look for why an echo of our own message was accepted
 * as inbound. See ADR-029.
 */
export class WhatsAppSelfChatLoopSuspected extends Error {
  readonly conversationId: string;
  readonly sends: number;
  readonly windowMs: number;

  constructor(conversationId: string, sends: number, windowMs: number) {
    super(
      `refusing to send to the self-chat "${conversationId}": ${sends} messages already sent there in the ` +
        `last ${windowMs}ms. This looks like a self-reply loop; sends are blocked until the window clears.`,
    );
    this.name = 'WhatsAppSelfChatLoopSuspected';
    this.conversationId = conversationId;
    this.sends = sends;
    this.windowMs = windowMs;
  }
}

/**
 * The slice of a Baileys socket this channel actually uses.
 *
 * Declared structurally rather than as `WASocket` so tests can supply a fake
 * without reimplementing three hundred methods, and so it is obvious at a glance
 * exactly which WhatsApp APIs this channel is capable of calling. Note what is
 * absent: group management, profile updates, status posting.
 */
export interface WhatsAppSocket {
  readonly ev: {
    on<T extends keyof BaileysEventMap>(event: T, listener: (arg: BaileysEventMap[T]) => void): void;
  };
  readonly user?: Contact | undefined;
  sendMessage(
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ): Promise<WAMessage | undefined>;
  sendPresenceUpdate(type: WAPresence, toJid?: string): Promise<void>;
  readMessages(keys: WAMessageKey[]): Promise<void>;
  logout(msg?: string): Promise<void>;
  end(error: Error | undefined): void | Promise<void>;
  requestPairingCode?(phoneNumber: string, customPairingCode?: string): Promise<string>;
}

/** Seams for tests and for the login CLI. Not part of the `Channel` port. */
export interface WhatsAppInternals {
  createSocket?: (config: UserFacingSocketConfig) => WhatsAppSocket;
  openAuth?: (dir: string, logger: Logger) => Promise<AuthHandle>;
  acquireLock?: (lockPath: string, logger: Logger) => Promise<InstanceLock>;
  fetchVersion?: () => Promise<WAVersion | undefined>;
  random?: () => number;
  now?: () => number;
  /** Schedule a reconnect. Overridable so tests never sit on a real timer. */
  setTimer?: (fn: () => void, ms: number) => { cancel: () => void };
  /**
   * Mint the `key.id` for an outbound message *before* it is sent.
   * Overridable so a test can make the echo-detection assertion deterministic.
   */
  newMessageId?: (ownJid?: string) => string;
}

/**
 * The real reconnect timer.
 *
 * Exported so a test can assert it holds the event loop open — see ADR-028. The
 * failure it guards against is silent: an unref'd reconnect timer lets node exit
 * with no error while a reconnect is pending.
 */
export function defaultSetTimer(fn: () => void, ms: number): { cancel: () => void } {
  const handle = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(handle) };
}

/** Bound so a long-lived process cannot grow a map of every message ever seen. */
const RECENT_MESSAGE_LIMIT = 500;

/**
 * Bound on the ids of messages *we* sent, kept so their echoes can be
 * recognised. Same shape as `RECENT_MESSAGE_LIMIT`: insertion-ordered, oldest
 * evicted first. An echo is delivered within seconds, so 500 sends of headroom
 * is orders of magnitude more than it needs.
 */
const OWN_SEND_ID_LIMIT = 500;

/**
 * Slack allowed when comparing a self-chat message's timestamp against the
 * moment this channel started. The timestamp is written by the *phone*, so a
 * small clock difference between the phone and this machine must not make a
 * genuine question look like replayed history. Old history is hours or days
 * old, so a minute of tolerance costs nothing.
 */
const SELF_CHAT_CLOCK_GRACE_MS = 60_000;

export class WhatsAppChannel implements Channel {
  readonly name = CHANNEL_NAME;
  readonly capabilities: ChannelCapabilities;

  readonly #config: WhatsAppConfig;
  readonly #logger: Logger;
  readonly #deps: ChannelDeps;
  /** The mention trigger, used for exactly one decision — see `#classifyOwnMessage`. */
  readonly #mention: MentionConfig;
  readonly #internals: Required<
    Pick<
      WhatsAppInternals,
      | 'createSocket'
      | 'openAuth'
      | 'acquireLock'
      | 'fetchVersion'
      | 'random'
      | 'now'
      | 'setTimer'
      | 'newMessageId'
    >
  >;

  readonly #messageHandlers: Array<(m: InboundMessage) => void> = [];
  readonly #statusHandlers: Array<(s: ChannelStatus) => void> = [];

  /**
   * THE never-initiate table: conversationId -> the JID we actually received on.
   * Written only by `#handleMessage`. Read only by `#resolveTarget`.
   */
  readonly #inboundConversations = new Map<string, string>();
  /** messageId -> raw message, for quoted replies and read receipts. Bounded. */
  readonly #recentMessages = new Map<string, WAMessage>();
  /** conversationId -> typing refresh timer. */
  readonly #typingTimers = new Map<string, { cancel: () => void }>();

  /**
   * SELF-CHAT LOOP DEFENCE 1 — `key.id`s of messages this bridge sent.
   *
   * In the self-chat our own reply comes back as `fromMe` with the *same*
   * `remoteJid` as the user's question: content and addressing cannot tell them
   * apart, only the id can. Written **synchronously before** `sendMessage()` is
   * awaited (the id is pre-generated), so no echo can outrun it. Bounded, in
   * insertion order, like `#recentMessages`.
   */
  readonly #ownSentIds = new Set<string>();
  /** SELF-CHAT LOOP DEFENCE 2 — timestamps of recent sends into the self-chat. */
  readonly #selfChatSendTimes: number[] = [];
  /**
   * LOOP DEFENCE 2, inbound half — timestamps of every accepted `fromMe`
   * message, self-chat *and* mention-triggered alike.
   *
   * One shared budget on purpose: a loop's engine is "we accepted our own
   * traffic as a request", and it is the same engine whichever chat it runs in.
   * Counting them together means a loop dies within ~`selfChatMaxRepliesPerWindow`
   * cycles even if it bounces between chats.
   */
  readonly #ownInboundTimes: number[] = [];
  /** True while the breaker is refusing self-chat traffic; re-arms the loud log. */
  #selfChatBreakerTripped = false;

  #sock: WhatsAppSocket | undefined;
  #auth: AuthHandle | undefined;
  #lock: InstanceLock | undefined;
  #started = false;
  #stopping = false;
  #attempt = 0;
  #reconnectTimer: { cancel: () => void } | undefined;
  #selfId: string | undefined;
  #connectPromise: Promise<void> | undefined;
  /** When `start()` ran. Self-chat messages older than this are replayed history. */
  #startedAt = 0;
  /** Memoized `selfJidSet(sock.user)`, invalidated when the socket is replaced. */
  #selfJids: ReadonlySet<string> = new Set<string>();
  #selfJidsSocket: WhatsAppSocket | undefined;
  #selfJidsUserId: string | undefined;

  constructor(config: WhatsAppConfig, deps: ChannelDeps, internals: WhatsAppInternals = {}) {
    this.#config = config;
    this.#deps = deps;
    this.#mention = deps.mention ?? MENTION_DISABLED;
    this.#logger = deps.logger.child({ mod: CHANNEL_NAME });
    this.capabilities = {
      typing: true,
      readReceipts: true,
      quotedReplies: true,
      markdown: 'whatsapp',
      maxMessageLength: config.maxMessageLength,
    };
    this.#internals = {
      createSocket: internals.createSocket ?? ((c) => makeWASocket(c)),
      openAuth: internals.openAuth ?? openAuthState,
      acquireLock:
        internals.acquireLock ?? ((lockPath, logger) => acquireInstanceLock(lockPath, { logger })),
      fetchVersion:
        internals.fetchVersion ??
        (async () => {
          const { version } = await fetchLatestBaileysVersion();
          return version;
        }),
      random: internals.random ?? Math.random,
      now: internals.now ?? Date.now,
      // Deliberately NOT unref'd — see `defaultSetTimer` and ADR-028. A pending
      // reconnect is the one state where the process MUST stay alive.
      setTimer: internals.setTimer ?? defaultSetTimer,
      // Baileys' own default, called with the same argument it would use:
      // `messages-send.js` does `messageId: generateMessageIDV2(sock.user?.id)`
      // and then spreads the caller's `options` over it, so passing our own
      // `messageId` overrides it and `key.id` becomes exactly this string
      // (`Utils/messages.js`: `id: options?.messageId || generateMessageIDV2()`).
      newMessageId: internals.newMessageId ?? ((ownJid) => generateMessageIDV2(ownJid)),
    };
  }

  // --- port surface --------------------------------------------------------

  onMessage(handler: (m: InboundMessage) => void): void {
    this.#messageHandlers.push(handler);
  }

  onStatus(handler: (s: ChannelStatus) => void): void {
    this.#statusHandlers.push(handler);
  }

  /**
   * Resolves once the socket exists and events are wired — **not** once
   * authenticated. QR pairing progress arrives through `onStatus`.
   */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#stopping = false;
    this.#startedAt = this.#internals.now();

    try {
      this.#lock = await this.#internals.acquireLock(this.lockPath, this.#logger);
      this.#emitStatus({ kind: 'connecting' });
      await this.#connect();
    } catch (err) {
      // Roll back so a caller that handles the error can retry, and so `stop()`
      // does not have to reason about a half-started channel.
      this.#started = false;
      await this.#releaseLock();
      throw err;
    }
  }

  /** Idempotent teardown. Safe to call from a signal handler and from core. */
  async stop(): Promise<void> {
    if (!this.#started && !this.#stopping) {
      await this.#releaseLock();
      return;
    }
    this.#stopping = true;
    this.#started = false;

    this.#reconnectTimer?.cancel();
    this.#reconnectTimer = undefined;
    for (const timer of this.#typingTimers.values()) timer.cancel();
    this.#typingTimers.clear();

    const sock = this.#sock;
    this.#sock = undefined;
    if (sock) {
      try {
        await sock.end(undefined);
      } catch (err) {
        this.#logger.debug({ err }, 'error closing whatsapp socket (ignored during stop)');
      }
    }

    await this.#releaseLock();
    this.#logger.info('whatsapp channel stopped');
  }

  async send(msg: OutboundMessage): Promise<void> {
    const sock = this.#sock;
    if (!sock) throw new WhatsAppNotConnected();

    const jid = await this.#resolveTarget(msg.conversationId);

    // DEFENCE 2: refuse before any bytes leave if this looks like a loop.
    // Throws — a caller must never quietly swallow this and try again.
    if (this.#isSelfJid(jid)) this.#guardSelfChatSend(msg.conversationId);

    const quoted = msg.replyToMessageId
      ? this.#recentMessages.get(msg.replyToMessageId)
      : undefined;

    // DEFENCE 1, and the whole reason the id is pre-generated rather than read
    // off the resolved promise: `sendMessage()` does not settle until WhatsApp
    // acknowledges the message, and the echo can be delivered to the socket
    // before that. Reading `result.key.id` afterwards would leave a window in
    // which the echo is processed while the set is still empty. Minting the id
    // here and recording it *synchronously* — no `await` between these two
    // statements and the send — closes that window entirely.
    const messageId = this.#internals.newMessageId(sock.user?.id ?? undefined);
    this.#rememberOwnSend(messageId);
    const options: MiscMessageGenerationOptions = {
      messageId,
      ...(quoted ? { quoted } : {}),
    };

    const result = await sock.sendMessage(jid, { text: msg.text }, options);

    // Belt and braces: if a future Baileys ever ignored `options.messageId`, the
    // id we recorded would be wrong and defence 1 would silently stop working.
    // Recording whatever it actually assigned costs one set entry.
    const assignedId = result?.key?.id;
    if (typeof assignedId === 'string' && assignedId.length > 0 && assignedId !== messageId) {
      this.#logger.warn(
        { requested: messageId, assigned: assignedId },
        'baileys did not honour our pre-generated message id; echo detection is relying on the fallback',
      );
      this.#rememberOwnSend(assignedId);
    }

    this.#logger.debug(
      { conversationId: msg.conversationId, length: msg.text.length, quoted: Boolean(quoted) },
      'sent whatsapp message',
    );

    // A reply ends the turn; stop claiming we are still typing.
    await this.#stopTyping(msg.conversationId, jid);
  }

  /**
   * Typing indicator. WhatsApp expires `composing` after ~10 s, so while core is
   * waiting on a slow agent run we re-send it on a timer — otherwise the chat
   * goes silent mid-"thought" and the reply arrives out of nowhere.
   *
   * Best-effort: a presence failure must never fail a turn.
   */
  async setTyping(conversationId: string, on: boolean): Promise<void> {
    const sock = this.#sock;
    if (!sock) return;

    let jid: string;
    try {
      jid = await this.#resolveTarget(conversationId);
    } catch (err) {
      this.#logger.warn({ err, conversationId }, 'refusing to send presence to an unknown chat');
      return;
    }

    if (!on) {
      await this.#stopTyping(conversationId, jid);
      return;
    }

    // A tripped breaker means we suspect a loop in this chat. "Typing…" on a
    // timer into a chat we have already refused to send to is pure bot noise.
    if (this.#isSelfJid(jid) && this.#selfChatSendBudget() <= 0) {
      this.#logger.warn(
        { conversationId },
        'not sending presence to the self-chat while the loop breaker is tripped',
      );
      return;
    }

    this.#typingTimers.get(conversationId)?.cancel();
    const refresh = (): void => {
      void this.#safePresence(jid, 'composing');
      this.#typingTimers.set(conversationId, this.#internals.setTimer(refresh, this.#config.typingRefreshMs));
    };
    await this.#safePresence(jid, 'composing');
    this.#typingTimers.set(conversationId, this.#internals.setTimer(refresh, this.#config.typingRefreshMs));
  }

  /** Blue ticks. Uses the raw message we kept, so we never fabricate a key. */
  async markRead(msg: InboundMessage): Promise<void> {
    if (!this.#config.markRead) return;
    const sock = this.#sock;
    if (!sock) return;
    const raw = this.#recentMessages.get(msg.messageId);
    if (!raw?.key) return;
    // A self-chat message is one we "sent" ourselves; WhatsApp has no notion of
    // blue-ticking your own note, and firing a receipt for it is a protocol op
    // with no user-visible effect. Skip it rather than send unexplained traffic.
    if (raw.key.fromMe) return;
    try {
      await sock.readMessages([raw.key]);
    } catch (err) {
      this.#logger.debug({ err, messageId: msg.messageId }, 'read receipt failed (ignored)');
    }
  }

  // --- extras used by `src/cli/login.ts` -----------------------------------

  /** Where the session material lives. */
  get authDir(): string {
    return this.#config.authDir ?? path.join(this.#deps.dataDir, 'auth', CHANNEL_NAME);
  }

  /** Pidfile guarding the auth session against a second process. */
  get lockPath(): string {
    return path.join(this.#deps.dataDir, `${CHANNEL_NAME}.pid`);
  }

  /** `whatsapp:<digits>` of the logged-in account, once connected. */
  get selfId(): string | undefined {
    return this.#selfId;
  }

  /** True after `openAuthState` found existing creds on disk. */
  get hadCredsOnDisk(): boolean {
    return this.#auth?.hadCredsOnDisk ?? false;
  }

  /**
   * Pairing-code login: WhatsApp shows an 8-character code to type on the phone
   * instead of a QR to scan. Verified present in baileys@7.0.0-rc13 as
   * `sock.requestPairingCode(phoneNumber, customPairingCode?)`; the argument
   * must be digits only, in E.164 order, with no `+`.
   */
  async requestPairingCode(phoneDigits: string): Promise<string> {
    const sock = this.#sock;
    if (!sock) throw new WhatsAppNotConnected();
    if (typeof sock.requestPairingCode !== 'function') {
      throw new Error('this build of baileys does not expose requestPairingCode()');
    }
    const digits = phoneDigits.replace(/\D/g, '');
    if (digits.length < 8) {
      throw new Error(`"${phoneDigits}" is not a plausible phone number (digits only, with country code, no +)`);
    }
    return sock.requestPairingCode(digits);
  }

  // --- connection ----------------------------------------------------------

  async #connect(): Promise<void> {
    if (this.#connectPromise) return this.#connectPromise;
    this.#connectPromise = this.#doConnect().finally(() => {
      this.#connectPromise = undefined;
    });
    return this.#connectPromise;
  }

  async #doConnect(): Promise<void> {
    const auth = this.#auth ?? (await this.#internals.openAuth(this.authDir, this.#logger));
    this.#auth = auth;

    let version: WAVersion | undefined;
    try {
      version = await this.#internals.fetchVersion();
    } catch (err) {
      // Not fatal: Baileys ships a bundled default. Presenting a slightly stale
      // protocol version is better than refusing to start.
      this.#logger.warn({ err }, 'could not fetch the latest WhatsApp protocol version; using the bundled default');
    }

    const socketConfig: UserFacingSocketConfig = {
      auth: auth.state,
      logger: this.#logger.child({ mod: 'baileys' }),
      browser: ['Ubuntu', this.#config.deviceName, '22.04.4'],
      markOnlineOnConnect: this.#config.markOnlineOnConnect,
      syncFullHistory: this.#config.syncFullHistory,
      generateHighQualityLinkPreview: false,
      ...(version ? { version } : {}),
    };

    const sock = this.#internals.createSocket(socketConfig);
    this.#sock = sock;

    sock.ev.on('creds.update', () => {
      void auth.saveCreds().catch((err: unknown) => {
        this.#logger.error({ err }, 'failed to persist whatsapp credentials');
      });
    });
    sock.ev.on('connection.update', (update) => {
      this.#onConnectionUpdate(update);
    });
    sock.ev.on('messages.upsert', (upsert) => {
      void this.#onUpsert(upsert).catch((err: unknown) => {
        this.#logger.error({ err }, 'failed handling inbound whatsapp messages');
      });
    });
  }

  #onConnectionUpdate(update: Partial<BaileysEventMap['connection.update']>): void {
    const { connection, lastDisconnect, qr } = update;

    if (typeof qr === 'string' && qr.length > 0) {
      // Pass the raw payload through: rendering belongs to whoever is watching
      // (the login CLI draws it; the daemon just logs that one is waiting).
      this.#emitStatus({ kind: 'qr', data: qr });
    }

    if (connection === 'connecting') {
      this.#emitStatus({ kind: 'connecting' });
      return;
    }

    if (connection === 'open') {
      this.#attempt = 0;
      this.#selfId = this.#sock?.user ? selfSenderId(this.#sock.user) : undefined;
      this.#logger.info({ selfId: this.#selfId }, 'whatsapp connected');
      this.#emitStatus(this.#selfId ? { kind: 'connected', selfId: this.#selfId } : { kind: 'connected' });
      return;
    }

    if (connection === 'close') {
      this.#onClose(lastDisconnect?.error);
    }
  }

  #onClose(error: Error | undefined): void {
    this.#sock = undefined;

    if (this.#stopping || !this.#started) {
      this.#logger.debug('whatsapp socket closed during shutdown');
      return;
    }

    const decision = classifyDisconnect(error);

    switch (decision.action) {
      case 'logged_out':
        this.#logger.error({ code: decision.code }, decision.reason);
        this.#emitStatus({ kind: 'logged_out', reason: decision.reason });
        void this.#haltAfterDisconnect();
        return;

      case 'fatal':
        this.#logger.fatal({ code: decision.code }, decision.reason);
        this.#emitStatus({ kind: 'disconnected', willReconnect: false, reason: decision.reason });
        this.#emitStatus({ kind: 'fatal', error: decision.reason });
        void this.#haltAfterDisconnect();
        return;

      case 'stop':
        this.#logger.error({ code: decision.code }, decision.reason);
        this.#emitStatus({ kind: 'disconnected', willReconnect: false, reason: decision.reason });
        void this.#haltAfterDisconnect();
        return;

      case 'reconnect':
        break;
    }

    this.#attempt += 1;
    const { maxAttempts, baseDelayMs, maxDelayMs } = this.#config.reconnect;
    if (this.#attempt > maxAttempts) {
      const reason = `${decision.reason} — gave up after ${maxAttempts} reconnect attempts`;
      this.#logger.fatal({ code: decision.code }, reason);
      this.#emitStatus({ kind: 'disconnected', willReconnect: false, reason });
      this.#emitStatus({ kind: 'fatal', error: reason });
      void this.#haltAfterDisconnect();
      return;
    }

    const delay = decision.immediate
      ? 0
      : backoffDelayMs(this.#attempt, { baseDelayMs, maxDelayMs, random: this.#internals.random });

    this.#logger.warn(
      { code: decision.code, attempt: this.#attempt, maxAttempts, delayMs: delay },
      `whatsapp disconnected: ${decision.reason}`,
    );
    this.#emitStatus({ kind: 'disconnected', willReconnect: true, reason: decision.reason });

    this.#reconnectTimer?.cancel();
    this.#reconnectTimer = this.#internals.setTimer(() => {
      this.#reconnectTimer = undefined;
      if (this.#stopping || !this.#started) return;
      this.#emitStatus({ kind: 'connecting' });
      void this.#connect().catch((err: unknown) => {
        this.#logger.error({ err }, 'whatsapp reconnect attempt failed');
        this.#onClose(err instanceof Error ? err : undefined);
      });
    }, delay);
  }

  /**
   * A terminal disconnect. Release the pidfile so a deliberate re-login can take
   * it, but leave `#started` alone so nothing silently reconnects.
   */
  async #haltAfterDisconnect(): Promise<void> {
    this.#started = false;
    this.#reconnectTimer?.cancel();
    this.#reconnectTimer = undefined;
    for (const timer of this.#typingTimers.values()) timer.cancel();
    this.#typingTimers.clear();
    await this.#releaseLock();
  }

  async #releaseLock(): Promise<void> {
    const lock = this.#lock;
    this.#lock = undefined;
    if (!lock) return;
    try {
      await lock.release();
    } catch (err) {
      this.#logger.debug({ err }, 'failed to release the whatsapp single-instance lock');
    }
  }

  // --- inbound -------------------------------------------------------------

  async #onUpsert({ messages, type }: BaileysEventMap['messages.upsert']): Promise<void> {
    // 'append' is history/offline replay being written into the local store.
    // Acting on it would re-answer questions from days ago after every restart.
    if (type !== 'notify') {
      this.#logger.debug({ type, count: messages.length }, 'ignoring non-notify message batch');
      return;
    }
    for (const message of messages) {
      try {
        await this.#handleMessage(message);
      } catch (err) {
        this.#logger.error({ err, messageId: message.key?.id }, 'failed handling a whatsapp message');
      }
    }
  }

  async #handleMessage(message: WAMessage): Promise<void> {
    const key = message.key;
    if (!key) return;

    const remoteJid = key.remoteJid;
    if (typeof remoteJid !== 'string') return;

    // Drops status@broadcast, broadcast lists and newsletters in one place.
    if (!isConversationalChat(remoteJid)) {
      this.#logger.debug({ remoteJid }, 'ignoring non-conversational chat');
      return;
    }

    const messageId = key.id;
    if (typeof messageId !== 'string' || messageId.length === 0) return;

    const timestamp = timestampMs(message.messageTimestamp, this.#internals.now);
    const isSelfChat = isSelfChatJid(
      { primary: remoteJid, alt: key.remoteJidAlt },
      this.#currentSelfJids(),
    );

    // The text is needed *here* rather than further down, because the mention
    // trigger is what admits one of our own messages from a chat that is not
    // the self-chat, and that decision has to be made before anything else.
    const { text, type, unwrapped } = extractMessage(message.message);

    // `fromMe` is normally "our own outbound traffic, ignore it". Two
    // exceptions: the self-chat, and a message carrying the mention trigger in
    // any other chat (ADR-031). Note this runs before `#rememberConversation`:
    // a `fromMe` message we reject must not make its chat repliable, or the
    // user texting a friend from their phone would quietly grant the bridge
    // permission to message that friend (ADR-010).
    let mentionTriggered = false;
    if (key.fromMe) {
      const decision = this.#classifyOwnMessage({ isSelfChat, messageId, remoteJid, timestamp, text });
      if (!decision.accept) return;
      mentionTriggered = decision.mentionTriggered;
    }

    const conversationId = conversationIdFor(key);
    if (!conversationId) return;

    const replyJid = normalizeJid(remoteJid);
    if (!replyJid) return;

    // Record the chat as "has messaged us" BEFORE the dedupe check: a redelivery
    // is still proof that this human started the conversation, and after a
    // restart the first delivery we see may well be a duplicate.
    this.#rememberConversation(conversationId, replyJid);

    // Baileys redelivers under the same key.id after reconnects and
    // placeholder-resends. The store is persistent, so this survives restarts.
    // The key is channel-scoped so it can never collide with core's own dedupe
    // on the bare messageId (core calls `store.seen(messageId)` too).
    if (await this.#deps.store.seen(`${CHANNEL_NAME}:recv:${replyJid}:${messageId}`)) {
      this.#logger.debug({ messageId, conversationId }, 'dropping duplicate whatsapp message');
      return;
    }

    const sender = senderJidsOf(key);
    // A `fromMe` message was sent by the linked account, by definition —
    // whatever chat it is in. Derive the id from `sock.user` rather than from
    // the chat JID: `sock.user` carries both the PN and the LID, so this still
    // resolves to the phone-number form (`whatsapp:919XXXXXXXXX` — what the
    // allowlist holds) even when WhatsApp addressed the chat purely by LID and
    // supplied no `remoteJidAlt`. It also covers the group case, where
    // `key.participant` is frequently absent on our own messages and deriving
    // from the chat JID would yield the *group*, which resolves to nobody.
    const senderId = (key.fromMe ? this.#currentSelfSenderId() : undefined) ?? toSenderId(sender);
    if (!senderId) {
      this.#logger.warn(
        { remoteJid, participant: key.participant },
        'could not derive a senderId for an inbound message; dropping it',
      );
      return;
    }

    if (text.length === 0) {
      this.#logger.debug({ conversationId, type }, 'ignoring whatsapp message with no text');
      return;
    }

    const isGroup = isGroupChat(remoteJid);
    const senderDisplay = displayNameOf(message.pushName);

    const inbound: InboundMessage = {
      channel: CHANNEL_NAME,
      conversationId,
      senderId,
      ...(senderDisplay ? { senderDisplay } : {}),
      text,
      isGroup,
      messageId,
      timestamp,
      ...(mentionTriggered ? { mentionTriggered: true } : {}),
      raw: message,
    };

    this.#rememberMessage(messageId, message);
    this.#logger.info(
      {
        conversationId,
        senderId,
        isGroup,
        isSelfChat,
        messageId,
        contentType: type,
        unwrapped,
        mentionTriggered,
        length: text.length,
        // If the allowlist is not matching, this is the line that explains why.
        senderIdCandidates: senderIdCandidates(sender),
      },
      'inbound whatsapp message',
    );
    this.#emit(inbound);
  }

  // --- self-chat: own identity ---------------------------------------------

  /**
   * The JIDs that identify the linked account, re-derived whenever the socket
   * object changes.
   *
   * A reconnect **replaces** the socket, so a value cached against the old one
   * would be stale; memoizing on `(socket, user.id)` makes the recomputation
   * automatic and keeps the per-message cost a pair of reference comparisons.
   * `sock.user` is also briefly `undefined` between socket creation and the
   * `connection: 'open'` event — that yields an empty set, which
   * `isSelfChatJid` treats as "not the self-chat" rather than guessing.
   */
  #currentSelfJids(): ReadonlySet<string> {
    const sock = this.#sock;
    const user = sock?.user;
    if (!sock || !user) return new Set<string>();
    if (this.#selfJidsSocket === sock && this.#selfJidsUserId === user.id) return this.#selfJids;
    const jids = selfJidSet(user);
    this.#selfJids = jids;
    this.#selfJidsSocket = sock;
    this.#selfJidsUserId = user.id;
    this.#logger.debug({ selfJids: [...jids] }, 'derived the linked account jids');
    return jids;
  }

  /** `whatsapp:<digits>` for the linked account, from the live socket. */
  #currentSelfSenderId(): string | undefined {
    const user = this.#sock?.user;
    return (user ? selfSenderId(user) : undefined) ?? this.#selfId;
  }

  /** Is this (already normalized) JID one of our own? */
  #isSelfJid(jid: string): boolean {
    return isSelfChatJid({ primary: jid }, this.#currentSelfJids());
  }

  // --- self-chat: loop defences --------------------------------------------

  /**
   * Decide whether a `fromMe` message is a genuine request from the user, and
   * whether the mention trigger is what let it in.
   *
   * THE HAZARD THIS GUARDS: when the bridge replies, that reply arrives back as
   * `fromMe` with the *same* `remoteJid` as the question. Accepting it would
   * produce a question→answer→question loop on the user's real personal number
   * — unbounded outbound traffic, which is the single fastest way to get an
   * unofficial WhatsApp client banned (ADR-006). Since ADR-031 that is true in
   * every chat the trigger reaches, not only the self-chat, which is why
   * defences 1 and 3 are checked **before** the chat is even classified.
   *
   * Refusals are silent by design: a `fromMe` message we reject is, in the
   * common case, the user texting a friend, and there is nothing to say about
   * it. Nothing here records the conversation, so a rejected message also
   * cannot make its chat repliable (ADR-010).
   */
  #classifyOwnMessage(msg: {
    isSelfChat: boolean;
    messageId: string;
    remoteJid: string;
    timestamp: number;
    text: string;
  }): { accept: boolean; mentionTriggered: boolean } {
    const REFUSE = { accept: false, mentionTriggered: false } as const;

    // 1. DEFENCE 1 — we sent this. The id was recorded before `sendMessage()`
    //    was awaited, so this check cannot lose a race with the echo. Checked
    //    first and for EVERY chat: an echo of a reply we sent into a friend's
    //    DM is exactly as dangerous as one in the self-chat, and if that reply
    //    quoted the trigger back it would otherwise re-enter here as a request.
    if (this.#ownSentIds.has(msg.messageId)) {
      this.#logger.debug(
        { messageId: msg.messageId, remoteJid: msg.remoteJid },
        'ignoring the echo of a message this bridge sent',
      );
      return REFUSE;
    }

    // 2. DEFENCE 3 — older than this process. `type !== 'notify'` already drops
    //    history sync, but a replayed message that did arrive as a notify would
    //    otherwise be answered, and our *own* past replies are not in the
    //    recv-dedupe store (they were never received).
    if (msg.timestamp < this.#startedAt - SELF_CHAT_CLOCK_GRACE_MS) {
      this.#logger.debug(
        { messageId: msg.messageId, timestamp: msg.timestamp, startedAt: this.#startedAt },
        'ignoring one of our own messages that predates this channel starting',
      );
      return REFUSE;
    }

    // 3. The self-chat: a request with no trigger needed, and the switch that
    //    turns the whole "Message yourself" UX off still governs it.
    if (msg.isSelfChat) {
      if (!this.#config.selfChat) return REFUSE;
      return { accept: this.#recordOwnInbound(), mentionTriggered: false };
    }

    // 4. Any other chat — a DM with a friend, a group. The trigger is the only
    //    way in. Without it this is the user talking to someone else, which
    //    must stay completely invisible to the bridge.
    if (!this.#mention.enabled || !hasMention(msg.text, this.#mention.trigger)) {
      this.#logger.debug({ remoteJid: msg.remoteJid }, "ignoring our own message in someone else's chat");
      return REFUSE;
    }

    // Whether the sender may *use* the trigger is not decided here. This
    // channel only knows the message came from the linked account; core
    // resolves the contact and enforces owner-only (ADR-031).
    this.#logger.info(
      { remoteJid: msg.remoteJid, messageId: msg.messageId },
      'accepting one of our own messages because it carries the mention trigger',
    );
    return { accept: this.#recordOwnInbound(), mentionTriggered: true };
  }

  /** Drop `times` older than the window and return how many remain. */
  #pruneWindow(times: number[]): number {
    const cutoff = this.#internals.now() - this.#config.selfChatWindowMs;
    while (times.length > 0 && (times[0] ?? 0) < cutoff) times.shift();
    return times.length;
  }

  /** Remaining self-chat sends allowed in the current window. */
  #selfChatSendBudget(): number {
    return this.#config.selfChatMaxRepliesPerWindow - this.#pruneWindow(this.#selfChatSendTimes);
  }

  /**
   * DEFENCE 2, send half — the backstop that saves the number if defence 1 has
   * a hole. Independent of ids entirely: it only counts how much we are talking
   * into this one chat.
   *
   * Refusals are deliberately **not** recorded, so the window drains and the
   * channel recovers on its own once the burst stops.
   */
  #guardSelfChatSend(conversationId: string): void {
    const used = this.#pruneWindow(this.#selfChatSendTimes);
    const { selfChatMaxRepliesPerWindow: max, selfChatWindowMs: windowMs } = this.#config;

    if (used >= max) {
      if (!this.#selfChatBreakerTripped) {
        this.#selfChatBreakerTripped = true;
        this.#logger.error(
          { conversationId, sends: used, windowMs, max },
          'SELF-CHAT LOOP BREAKER TRIPPED: refusing to send any more messages into the self-chat. ' +
            'This almost certainly means an echo of our own reply was accepted as an inbound request. ' +
            'Sends resume once the window clears; see ADR-029.',
        );
        void this.#deps.store
          .audit({
            kind: 'send_refused',
            channel: CHANNEL_NAME,
            conversationId,
            detail: { reason: 'self-chat loop breaker tripped', sends: used, windowMs },
          })
          .catch(() => undefined);
      } else {
        this.#logger.warn({ conversationId, sends: used }, 'self-chat send refused; breaker still tripped');
      }
      throw new WhatsAppSelfChatLoopSuspected(conversationId, used, windowMs);
    }

    if (this.#selfChatBreakerTripped) {
      this.#selfChatBreakerTripped = false;
      this.#logger.warn({ conversationId }, 'self-chat loop breaker cleared; sends are allowed again');
    }
    this.#selfChatSendTimes.push(this.#internals.now());
  }

  /**
   * The inbound half of defence 2. Returns false — and refuses the message —
   * when our own account is producing requests faster than a human plausibly
   * could.
   *
   * One budget for every accepted `fromMe` message, self-chat and
   * mention-triggered alike: a loop that bounced between two chats would
   * otherwise get a fresh allowance in each. This is the layer that stops a
   * loop's *engine*, before an agent run is ever spawned.
   */
  #recordOwnInbound(): boolean {
    const used = this.#pruneWindow(this.#ownInboundTimes);
    const { selfChatMaxRepliesPerWindow: max, selfChatWindowMs: windowMs } = this.#config;
    if (used >= max) {
      this.#logger.error(
        { requests: used, windowMs, max },
        'LOOP BREAKER TRIPPED (inbound): dropping our own messages. ' +
          'More requests arrived from this account than a human would send; suspecting an echo loop.',
      );
      return false;
    }
    this.#ownInboundTimes.push(this.#internals.now());
    return true;
  }

  /** Bounded, insertion-ordered — same eviction discipline as `#recentMessages`. */
  #rememberOwnSend(messageId: string): void {
    this.#ownSentIds.add(messageId);
    while (this.#ownSentIds.size > OWN_SEND_ID_LIMIT) {
      const oldest = this.#ownSentIds.values().next();
      if (oldest.done) break;
      this.#ownSentIds.delete(oldest.value);
    }
  }

  // --- never-initiate plumbing --------------------------------------------

  #rememberConversation(conversationId: string, replyJid: string): void {
    this.#inboundConversations.set(conversationId, replyJid);
  }

  /**
   * The ONLY place a send target is produced.
   *
   * 1. a chat that messaged us this process lifetime -> the exact JID it used;
   * 2. otherwise, a conversation the `Store` already has a session for — that
   *    session can only exist because a previous run received a message there —
   *    and only if the id is itself a conversational JID;
   * 3. otherwise: refuse.
   */
  async #resolveTarget(conversationId: string): Promise<string> {
    const known = this.#inboundConversations.get(conversationId);
    if (known) return known;

    const session = await this.#deps.store.getSession(conversationId);
    if (session && isConversationalChat(conversationId)) {
      const jid = normalizeJid(conversationId);
      if (jid) {
        this.#logger.debug({ conversationId }, 'resolved send target from a persisted session');
        this.#rememberConversation(conversationId, jid);
        return jid;
      }
    }

    this.#logger.error(
      { conversationId },
      'REFUSING to send: this channel may only reply to chats that have messaged it. ' +
        'No inbound message and no stored session exist for this conversation.',
    );
    void this.#deps.store
      .audit({
        kind: 'send_refused',
        channel: CHANNEL_NAME,
        conversationId,
        detail: { reason: 'never-initiate invariant: no inbound message for this conversation' },
      })
      .catch(() => undefined);
    throw new WhatsAppInitiationRefused(conversationId);
  }

  // --- small helpers -------------------------------------------------------

  async #stopTyping(conversationId: string, jid: string): Promise<void> {
    this.#typingTimers.get(conversationId)?.cancel();
    this.#typingTimers.delete(conversationId);
    await this.#safePresence(jid, 'paused');
  }

  async #safePresence(jid: string, presence: WAPresence): Promise<void> {
    const sock = this.#sock;
    if (!sock) return;
    try {
      await sock.sendPresenceUpdate(presence, jid);
    } catch (err) {
      this.#logger.debug({ err, presence }, 'presence update failed (ignored)');
    }
  }

  #rememberMessage(messageId: string, message: WAMessage): void {
    this.#recentMessages.set(messageId, message);
    while (this.#recentMessages.size > RECENT_MESSAGE_LIMIT) {
      const oldest = this.#recentMessages.keys().next();
      if (oldest.done) break;
      this.#recentMessages.delete(oldest.value);
    }
  }

  #emit(message: InboundMessage): void {
    for (const handler of this.#messageHandlers) {
      try {
        handler(message);
      } catch (err) {
        this.#logger.error({ err }, 'an inbound message handler threw');
      }
    }
  }

  #emitStatus(status: ChannelStatus): void {
    for (const handler of this.#statusHandlers) {
      try {
        handler(status);
      } catch (err) {
        this.#logger.error({ err }, 'a status handler threw');
      }
    }
  }
}

export const whatsappChannel: ChannelRegistration<WhatsAppConfig> = {
  name: CHANNEL_NAME,
  configSchema: WhatsAppConfigSchema,
  create: (config, deps) => new WhatsAppChannel(config, deps),
};

export { openAuthState, clearAuthState, hasExistingCreds } from './auth.js';
export { extractMessage, extractText } from './extract.js';
export { classifyChat, isConversationalChat, isSelfChatJid, selfJidSet, toSenderId } from './jid.js';
export { acquireInstanceLock, InstanceLockError } from './lock.js';
export type { AuthHandle } from './auth.js';
export type { InstanceLock } from './lock.js';
