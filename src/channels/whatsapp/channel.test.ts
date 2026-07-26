/**
 * Behavioural tests for the WhatsApp channel, driven entirely by a fake socket.
 *
 * NOTHING here touches the real WhatsApp network, and nothing here needs a
 * paired account. The two properties that matter most are covered explicitly:
 *
 *   1. dedupe — Baileys redelivers the same `key.id` after reconnects and
 *      placeholder-resends, and the store is persistent so it must survive a
 *      restart too;
 *   2. the never-initiate invariant — `send()` must be *structurally* unable to
 *      message a chat that has not messaged us.
 */

import { initAuthCreds } from 'baileys';
import type { Contact, WAMessage } from 'baileys';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AuditEvent,
  RateLimitDecision,
  RateLimitPolicy,
  SessionMeta,
  SessionRecord,
  Store,
} from '../../store/Store.js';
import type { ChannelStatus, InboundMessage } from '../../types/message.js';
import { createLogger } from '../../util/logger.js';
import type { ChannelDeps } from '../registry.js';
import type { AuthHandle } from './auth.js';
import {
  WhatsAppChannel,
  WhatsAppConfigSchema,
  WhatsAppInitiationRefused,
  WhatsAppSelfChatLoopSuspected,
  type WhatsAppSocket,
} from './index.js';
import type { InstanceLock } from './lock.js';

// --- fakes -----------------------------------------------------------------

const PN = '919111111111@s.whatsapp.net';
const PN_ID = 'whatsapp:919111111111';
const OTHER_PN = '447700900000@s.whatsapp.net';
const LID = '183746152837465@lid';
const GROUP = '120363001122334455@g.us';

// --- the linked account itself (the "Message yourself" chat) ----------------
// A placeholder number, per CLAUDE.md: a real one must never enter the repo.
// `SELF_DEVICE` carries the `:12` device suffix that `sock.user.id` really
// has — the self-chat's `remoteJid` never does, so nothing matches until
// `jidNormalizedUser` has stripped it. That is the point of the constant.
const SELF_PN = '919000000001@s.whatsapp.net';
const SELF_DEVICE = '919000000001:12@s.whatsapp.net';
const SELF_LID = '277889900112233@lid';
const SELF_ID = 'whatsapp:919000000001';

/** `now()` in the harness, and the timestamp a "fresh" message carries. */
const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = 1_700_000_000;

function selfUser(): Contact {
  return { id: SELF_DEVICE, lid: SELF_LID, phoneNumber: SELF_PN, name: 'me' };
}

/** Minimal in-memory `Store`. Shared between channel instances to model a restart. */
class MemoryStore implements Store {
  readonly seenIds = new Set<string>();
  readonly sessions = new Map<string, SessionRecord>();
  readonly audits: AuditEvent[] = [];

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async getSession(conversationId: string): Promise<SessionRecord | undefined> {
    return this.sessions.get(conversationId);
  }

  async saveSession(
    conversationId: string,
    sessionId: string,
    _meta?: SessionMeta,
  ): Promise<SessionRecord> {
    const record: SessionRecord = {
      conversationId,
      sessionId,
      createdAt: 0,
      updatedAt: 0,
      turns: 1,
    };
    this.sessions.set(conversationId, record);
    return record;
  }

  async clearSession(conversationId: string): Promise<void> {
    this.sessions.delete(conversationId);
  }

  async listSessions(): Promise<SessionRecord[]> {
    return [...this.sessions.values()];
  }

  async seen(messageId: string): Promise<boolean> {
    if (this.seenIds.has(messageId)) return true;
    this.seenIds.add(messageId);
    return false;
  }

  async consumeRateLimit(_key: string, _policy: RateLimitPolicy): Promise<RateLimitDecision> {
    return { allowed: true, remainingMinute: 1, remainingDay: 1 };
  }

  async checkRateLimit(_key: string, _policy: RateLimitPolicy): Promise<RateLimitDecision> {
    return { allowed: true, remainingMinute: 1, remainingDay: 1 };
  }

  async audit(event: AuditEvent): Promise<void> {
    this.audits.push(event);
  }
}

interface FakeSocket extends Omit<WhatsAppSocket, 'user'> {
  emit(event: string, arg: unknown): void;
  /** Mutable so a test can model the window after a reconnect, before we know who we are. */
  user: Contact | undefined;
  readonly sent: Array<{
    jid: string;
    text: string;
    quotedId: string | undefined;
    /** The id the channel pre-generated and passed as `options.messageId`. */
    messageId: string | undefined;
  }>;
  readonly presence: Array<{ jid: string | undefined; type: string }>;
  readonly read: string[][];
  ended: boolean;
  /**
   * Model the echo-vs-promise race: deliver our own message back as a `notify`
   * *before* `sendMessage()` resolves. This is the ordering the real socket can
   * produce, because the promise only settles once WhatsApp acknowledges.
   */
  echoBeforeResolve: boolean;
}

function makeFakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<(arg: unknown) => void>>();
  const sent: FakeSocket['sent'] = [];
  const presence: FakeSocket['presence'] = [];
  const read: string[][] = [];

  const sock: FakeSocket = {
    ev: {
      // The one cast in this file: the fake stores handlers untyped and
      // re-narrows on emit. The channel only ever sees the real typed signature.
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener as (arg: unknown) => void);
        listeners.set(event, list);
      },
    },
    user: selfUser(),
    sendMessage: async (jid, content, options) => {
      const text = 'text' in content && typeof content.text === 'string' ? content.text : '';
      const messageId = options?.messageId;
      sent.push({ jid, text, quotedId: options?.quoted?.key?.id ?? undefined, messageId });

      if (sock.echoBeforeResolve && messageId !== undefined) {
        // A *current* timestamp on purpose: the echo must be stopped by the id,
        // not incidentally by the "older than this process" gate.
        sock.emit('messages.upsert', {
          messages: [selfMessage({ id: messageId, remoteJid: jid, text })],
          type: 'notify',
        });
        // Let the channel's async upsert handler run before we resolve.
        await new Promise((r) => setImmediate(r));
      }

      // Baileys returns the `proto.WebMessageInfo` it built, whose `key.id` is
      // `options.messageId` when one was supplied.
      return { key: { id: messageId ?? 'GENERATED', remoteJid: jid, fromMe: true } } as WAMessage;
    },
    sendPresenceUpdate: async (type, toJid) => {
      presence.push({ jid: toJid, type });
    },
    readMessages: async (keys) => {
      read.push(keys.map((k) => k.id ?? ''));
    },
    logout: async () => {},
    end: () => {
      sock.ended = true;
    },
    requestPairingCode: async () => 'ABCD1234',
    emit: (event, arg) => {
      for (const listener of listeners.get(event) ?? []) listener(arg);
    },
    sent,
    presence,
    read,
    ended: false,
    echoBeforeResolve: false,
  };
  return sock;
}

interface Harness {
  channel: WhatsAppChannel;
  store: MemoryStore;
  sockets: FakeSocket[];
  socket: () => FakeSocket;
  messages: InboundMessage[];
  statuses: ChannelStatus[];
  timers: Array<{ fn: () => void; ms: number; cancelled: boolean }>;
  runTimers: () => void;
  lockReleased: () => boolean;
  /** Move the injected clock, so a sliding window can be aged out without waiting. */
  setNow: (ms: number) => void;
}

async function harness(
  overrides: Record<string, unknown> = {},
  depsOverrides: Partial<ChannelDeps> = {},
): Promise<Harness> {
  const config = WhatsAppConfigSchema.parse({ enabled: true, authDir: '/tmp/never-used', ...overrides });
  const store = new MemoryStore();
  const logger = createLogger({ level: 'silent' });
  const deps: ChannelDeps = { logger, store, dataDir: '/tmp/never-used', ...depsOverrides };

  const sockets: FakeSocket[] = [];
  const timers: Harness['timers'] = [];
  let released = false;
  let nowMs = NOW_MS;

  const auth: AuthHandle = {
    dir: '/tmp/never-used',
    state: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } },
    saveCreds: async () => {},
    hadCredsOnDisk: true,
  };
  const lock: InstanceLock = {
    path: '/tmp/never-used.pid',
    pid: 1,
    release: async () => {
      released = true;
    },
  };

  const channel = new WhatsAppChannel(config, deps, {
    createSocket: () => {
      const sock = makeFakeSocket();
      sockets.push(sock);
      return sock;
    },
    openAuth: async () => auth,
    acquireLock: async () => lock,
    fetchVersion: async () => undefined,
    random: () => 0.5,
    now: () => nowMs,
    // Deterministic, so the echo-detection assertions name an exact id.
    newMessageId: () => `OUT-${sockets.at(-1)?.sent.length ?? 0}`,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      timers.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
  });

  const messages: InboundMessage[] = [];
  const statuses: ChannelStatus[] = [];
  channel.onMessage((m) => messages.push(m));
  channel.onStatus((s) => statuses.push(s));
  await channel.start();

  const lastSocket = (): FakeSocket => {
    const sock = sockets.at(-1);
    if (!sock) throw new Error('no socket was created');
    return sock;
  };

  return {
    channel,
    store,
    sockets,
    socket: lastSocket,
    messages,
    statuses,
    timers,
    runTimers: () => {
      const pending = timers.filter((t) => !t.cancelled);
      timers.length = 0;
      for (const t of pending) t.fn();
    },
    lockReleased: () => released,
    setNow: (ms: number) => {
      nowMs = ms;
    },
  };
}

interface FakeMessageOptions {
  id?: string;
  remoteJid?: string;
  remoteJidAlt?: string;
  participant?: string;
  participantAlt?: string;
  fromMe?: boolean;
  text?: string;
  content?: Record<string, unknown>;
  pushName?: string;
  /** Unix **seconds**, as WhatsApp sends it. Defaults to "old". */
  timestamp?: number;
}

function fakeMessage(opts: FakeMessageOptions = {}): Record<string, unknown> {
  const message = opts.content ?? (opts.text === undefined ? { conversation: 'hi' } : { conversation: opts.text });
  return {
    key: {
      id: opts.id ?? 'MSG1',
      remoteJid: opts.remoteJid ?? PN,
      ...(opts.remoteJidAlt ? { remoteJidAlt: opts.remoteJidAlt } : {}),
      ...(opts.participant ? { participant: opts.participant } : {}),
      ...(opts.participantAlt ? { participantAlt: opts.participantAlt } : {}),
      fromMe: opts.fromMe ?? false,
    },
    message,
    messageTimestamp: opts.timestamp ?? 1_600_000_000,
    pushName: opts.pushName ?? 'Nikhil',
  };
}

/**
 * A message in the linked account's own chat, exactly as WhatsApp delivers one:
 * `fromMe: true`, `remoteJid` is our own JID, and the timestamp is current.
 * This is both what the user types there AND what our own reply echoes back as
 * — which is the entire hazard.
 */
function selfMessage(opts: FakeMessageOptions = {}): Record<string, unknown> {
  return fakeMessage({
    remoteJid: SELF_PN,
    fromMe: true,
    timestamp: NOW_SECONDS,
    ...opts,
  });
}

function upsert(h: Harness, messages: unknown[], type: 'notify' | 'append' = 'notify'): void {
  h.socket().emit('messages.upsert', { messages, type });
}

// --- tests -----------------------------------------------------------------

describe('inbound mapping', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });

  it('maps a 1:1 text message onto InboundMessage', async () => {
    upsert(h, [fakeMessage({ text: 'what changed yesterday?' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    expect(h.messages[0]).toMatchObject({
      channel: 'whatsapp',
      conversationId: PN,
      senderId: PN_ID,
      senderDisplay: 'Nikhil',
      text: 'what changed yesterday?',
      isGroup: false,
      messageId: 'MSG1',
      timestamp: 1_600_000_000_000,
    });
    expect(h.messages[0]?.raw).toBeDefined();
  });

  it('uses the group participant as the sender, not the group jid', async () => {
    upsert(h, [fakeMessage({ remoteJid: GROUP, participant: PN, id: 'G1' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    expect(h.messages[0]).toMatchObject({
      conversationId: GROUP,
      senderId: PN_ID,
      isGroup: true,
    });
  });

  it('resolves a LID-addressed chat to the phone-number senderId', async () => {
    upsert(h, [fakeMessage({ remoteJid: LID, remoteJidAlt: PN, id: 'L1' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    expect(h.messages[0]?.senderId).toBe(PN_ID);
    expect(h.messages[0]?.conversationId).toBe(PN);
  });

  it('ignores everything that is not type "notify" (history / offline replay)', async () => {
    upsert(h, [fakeMessage({ id: 'H1' })], 'append');
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('ignores our own messages in a chat with someone else', async () => {
    upsert(h, [fakeMessage({ fromMe: true, id: 'S1' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it.each([
    ['status', 'status@broadcast'],
    ['broadcast list', '12345@broadcast'],
    ['newsletter', '120363099887766@newsletter'],
  ])('ignores %s chats', async (_label, jid) => {
    upsert(h, [fakeMessage({ remoteJid: jid, id: 'B1', participant: PN })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('ignores a message with no text (a bare photo)', async () => {
    upsert(h, [fakeMessage({ content: { imageMessage: {} }, id: 'I1' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('unwraps a disappearing message', async () => {
    upsert(h, [
      fakeMessage({ content: { ephemeralMessage: { message: { conversation: 'ghost' } } }, id: 'E1' }),
    ]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]?.text).toBe('ghost');
  });

  it('survives a handler that throws', async () => {
    h.channel.onMessage(() => {
      throw new Error('handler exploded');
    });
    upsert(h, [fakeMessage({ id: 'T1' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
  });
});

describe('dedupe', () => {
  it('emits a redelivered message only once', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'DUP' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    upsert(h, [fakeMessage({ id: 'DUP' })]);
    upsert(h, [fakeMessage({ id: 'DUP' })]);
    await new Promise((r) => setImmediate(r));

    expect(h.messages).toHaveLength(1);
  });

  it('deduplicates within a single upsert batch', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'BATCH' }), fakeMessage({ id: 'BATCH' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(1);
  });

  it('does not confuse two different messages', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'A' }), fakeMessage({ id: 'B' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));
  });

  it('scopes its dedupe key so it cannot collide with core\'s own store.seen(messageId)', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'SCOPED' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    // Core calls `store.seen(messageId)` with the bare id; that must still be
    // a first sighting, or every message would be dropped by the pipeline.
    expect(await h.store.seen('SCOPED')).toBe(false);
    expect([...h.store.seenIds].some((k) => k.startsWith('whatsapp:recv:'))).toBe(true);
  });
});

/**
 * The self-chat — the "Message yourself" note-to-self chat.
 *
 * Every message here is `fromMe`, including our own replies, so these tests are
 * the ones standing between the user's real personal number and an infinite
 * self-reply loop. See ADR-029.
 */
describe('the self-chat', () => {
  it('delivers a fromMe message in the self-chat as a real inbound request', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'SELF1', text: 'what changed yesterday?' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    // senderId MUST be the same id the allowlist holds for the owner, or the
    // contact never resolves and the whole feature is pointless. Note this only
    // works because `sock.user.id`'s `:12` device suffix was normalized away.
    expect(h.messages[0]).toMatchObject({
      conversationId: SELF_PN,
      senderId: SELF_ID,
      text: 'what changed yesterday?',
      isGroup: false,
      messageId: 'SELF1',
    });
  });

  it('resolves the senderId to the phone number even for a LID-only self-chat', async () => {
    const h = await harness();
    // No `remoteJidAlt`: the chat JID alone yields only `whatsapp:lid:...`,
    // which would never match the allowlist. The id has to come from sock.user.
    upsert(h, [selfMessage({ id: 'SELFLID', remoteJid: SELF_LID })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]?.senderId).toBe(SELF_ID);
  });

  it('still drops a fromMe message in a chat with someone else', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'FRIEND', remoteJid: PN, fromMe: true, timestamp: NOW_SECONDS })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('does not let a fromMe message make a stranger\'s chat repliable', async () => {
    const h = await harness();
    // Texting a friend from the phone must not grant the bridge permission to
    // message that friend — that would quietly weaken ADR-010.
    upsert(h, [fakeMessage({ id: 'FRIEND2', remoteJid: OTHER_PN, fromMe: true, timestamp: NOW_SECONDS })]);
    await new Promise((r) => setImmediate(r));

    await expect(h.channel.send({ conversationId: OTHER_PN, text: 'hi' })).rejects.toBeInstanceOf(
      WhatsAppInitiationRefused,
    );
    expect(h.socket().sent).toHaveLength(0);
  });

  it('leaves a normal inbound from another person completely unaffected', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'N1', text: 'hello' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({ conversationId: PN, senderId: PN_ID, text: 'hello' });

    await h.channel.send({ conversationId: PN, text: 'hi back' });
    expect(h.socket().sent).toHaveLength(1);
  });

  // --- DEFENCE 1: our own sent ids ------------------------------------------

  it('does NOT re-process the echo of its own reply into the self-chat', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'ASK', text: 'ping' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: SELF_PN, text: 'pong' });
    const sentId = h.socket().sent[0]?.messageId;
    if (sentId === undefined) throw new Error('the channel did not pre-generate a message id');

    // The echo: `fromMe`, same chat, fresh timestamp, and text that is not the
    // question. NOTHING except `key.id` distinguishes it from a real request —
    // delete `#ownSentIds` and this message is delivered, and the bridge
    // answers its own answer forever.
    upsert(h, [selfMessage({ id: sentId, text: 'pong' })]);
    await new Promise((r) => setImmediate(r));

    expect(h.messages).toHaveLength(1);
  });

  it('records the outbound id before the send resolves, so an early echo is still caught', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'ASK2', text: 'ping' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    // The socket delivers our own message back BEFORE sendMessage() settles.
    // Reading the id off the resolved promise would leave exactly this window.
    h.socket().echoBeforeResolve = true;
    await h.channel.send({ conversationId: SELF_PN, text: 'pong' });
    await new Promise((r) => setImmediate(r));

    expect(h.messages).toHaveLength(1);
  });

  it('pre-generates an id for every send, not only self-chat ones', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'X1' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: PN, text: 'hi' });
    expect(h.socket().sent[0]?.messageId).toBeTruthy();
  });

  // --- DEFENCE 2: the circuit breaker ---------------------------------------

  it('trips the circuit breaker under a burst and refuses further self-chat sends', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 3, selfChatWindowMs: 60_000 });
    upsert(h, [selfMessage({ id: 'B0', text: 'go' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    for (let i = 0; i < 3; i += 1) {
      await h.channel.send({ conversationId: SELF_PN, text: `reply ${i}` });
    }
    expect(h.socket().sent).toHaveLength(3);

    await expect(h.channel.send({ conversationId: SELF_PN, text: 'one too many' })).rejects.toBeInstanceOf(
      WhatsAppSelfChatLoopSuspected,
    );
    // The refusal happens BEFORE any bytes leave.
    expect(h.socket().sent).toHaveLength(3);

    // ...and it stays refused for the rest of the window.
    await expect(h.channel.send({ conversationId: SELF_PN, text: 'still no' })).rejects.toBeInstanceOf(
      WhatsAppSelfChatLoopSuspected,
    );
    expect(h.socket().sent).toHaveLength(3);
  });

  it('recovers once the window clears', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 2, selfChatWindowMs: 60_000 });
    upsert(h, [selfMessage({ id: 'B1', text: 'go' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: SELF_PN, text: 'a' });
    await h.channel.send({ conversationId: SELF_PN, text: 'b' });
    await expect(h.channel.send({ conversationId: SELF_PN, text: 'c' })).rejects.toBeInstanceOf(
      WhatsAppSelfChatLoopSuspected,
    );

    h.setNow(NOW_MS + 60_001);
    await h.channel.send({ conversationId: SELF_PN, text: 'after the window' });
    expect(h.socket().sent).toHaveLength(3);
    expect(h.socket().sent.at(-1)?.text).toBe('after the window');
  });

  it('audits the trip so it is visible after the fact', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 1 });
    upsert(h, [selfMessage({ id: 'B2', text: 'go' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: SELF_PN, text: 'a' });
    await expect(h.channel.send({ conversationId: SELF_PN, text: 'b' })).rejects.toThrow();
    await vi.waitFor(() =>
      expect(
        h.store.audits.some(
          (a) => a.kind === 'send_refused' && a.conversationId === SELF_PN,
        ),
      ).toBe(true),
    );
  });

  it('does not send "typing..." into the self-chat while the breaker is tripped', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 1 });
    upsert(h, [selfMessage({ id: 'B3', text: 'go' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: SELF_PN, text: 'a' });
    const before = h.socket().presence.length;
    await h.channel.setTyping(SELF_PN, true);
    expect(h.socket().presence).toHaveLength(before);
  });

  it('blocks only the self-chat, never a real contact', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 1 });
    upsert(h, [selfMessage({ id: 'B4', text: 'go' }), fakeMessage({ id: 'B5', text: 'hi' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));

    await h.channel.send({ conversationId: SELF_PN, text: 'a' });
    await expect(h.channel.send({ conversationId: SELF_PN, text: 'b' })).rejects.toThrow();

    // A different chat is unaffected by the self-chat breaker.
    await h.channel.send({ conversationId: PN, text: 'still fine' });
    expect(h.socket().sent.at(-1)).toMatchObject({ jid: PN, text: 'still fine' });
  });

  it('stops accepting self-chat requests arriving faster than a human could send them', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 3 });
    for (let i = 0; i < 8; i += 1) upsert(h, [selfMessage({ id: `F${i}`, text: `q${i}` })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(3));
    await new Promise((r) => setImmediate(r));

    // The inbound half of the breaker: even with id-tracking removed entirely,
    // a loop dies after this many cycles instead of running forever.
    expect(h.messages).toHaveLength(3);
  });

  // --- DEFENCE 3: timestamps ------------------------------------------------

  it('ignores a self-chat message that predates the channel starting', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'OLD', timestamp: 1_600_000_000 })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('tolerates a small clock difference between the phone and this machine', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'SKEW', timestamp: NOW_SECONDS - 30 })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
  });

  // --- ADR-010 is neither weakened nor broken -------------------------------

  it('permits replying to the self-chat once it has messaged us', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'R1', text: 'ping' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: SELF_PN, text: 'pong' });
    expect(h.socket().sent).toMatchObject([{ jid: SELF_PN, text: 'pong' }]);
  });

  it('refuses the self-chat before it has ever messaged us, like any other chat', async () => {
    const h = await harness();
    await expect(h.channel.send({ conversationId: SELF_PN, text: 'unprompted' })).rejects.toBeInstanceOf(
      WhatsAppInitiationRefused,
    );
    expect(h.socket().sent).toHaveLength(0);
  });

  it('does not fire a read receipt for a self-chat message', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'RRSELF' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    const inbound = h.messages[0];
    if (!inbound) throw new Error('expected an inbound message');
    await h.channel.markRead(inbound);
    expect(h.socket().read).toHaveLength(0);
  });

  // --- reconnection ---------------------------------------------------------

  it('re-derives the linked account after a reconnect replaces the socket', async () => {
    const h = await harness();
    upsert(h, [selfMessage({ id: 'PRE', text: 'before' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    const err = new Error('boom 428') as Error & { output: { statusCode: number } };
    err.output = { statusCode: 428 };
    h.socket().emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: err, date: new Date() },
    });
    h.runTimers();
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));

    // The replacement socket has not learned who we are yet. Not knowing our own
    // identity must mean "no self-chat", never a guess.
    h.socket().user = undefined;
    upsert(h, [selfMessage({ id: 'GAP', text: 'during' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(1);

    // Once it does, the self-chat works again — derived from the NEW object, so
    // a value cached against the dead socket would fail here.
    h.socket().user = selfUser();
    h.socket().emit('connection.update', { connection: 'open' });
    upsert(h, [selfMessage({ id: 'POST', text: 'after' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));
    expect(h.messages[1]).toMatchObject({ senderId: SELF_ID, text: 'after' });
  });

  // --- the off switch -------------------------------------------------------

  it('drops every fromMe message when selfChat is disabled', async () => {
    const h = await harness({ selfChat: false });
    upsert(h, [selfMessage({ id: 'OFF1', text: 'hello me' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('still answers other people when selfChat is disabled', async () => {
    const h = await harness({ selfChat: false });
    upsert(h, [fakeMessage({ id: 'OFF2', text: 'hi' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]?.senderId).toBe(PN_ID);
  });

  it('defaults selfChat on, because it is the primary UX', () => {
    expect(WhatsAppConfigSchema.parse({ enabled: true }).selfChat).toBe(true);
  });
});

/**
 * ADR-031 — the `@claude` trigger.
 *
 * The channel's whole job here is one decision: is this `fromMe` message in
 * somebody else's chat a request, or the owner texting a friend? It answers
 * that from the text alone and marks what it admits. It does NOT decide who is
 * allowed to use the trigger — that is `core/middleware/mention.ts`, from the
 * resolved contact's role.
 */
describe('the mention trigger', () => {
  const MENTION: Partial<ChannelDeps> = { mention: { enabled: true, trigger: '@claude' } };

  /** One of our own messages in a chat with someone else — the new case. */
  function outgoing(opts: FakeMessageOptions = {}): Record<string, unknown> {
    return fakeMessage({ remoteJid: OTHER_PN, fromMe: true, timestamp: NOW_SECONDS, ...opts });
  }

  it('accepts one of our own messages in a friend\'s chat when it carries the trigger', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M1', text: '@claude what does the router do?' })]);

    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({
      conversationId: OTHER_PN,
      // The linked account is the sender, whatever chat it was typed in.
      senderId: SELF_ID,
      mentionTriggered: true,
      isGroup: false,
    });
    // The channel does not strip: core does, after it knows who is asking.
    expect(h.messages[0]?.text).toBe('@claude what does the router do?');
  });

  it('still ignores our own message in a friend\'s chat without the trigger', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M2', text: 'see you at 8' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('does not flag an ordinary inbound from another person', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [fakeMessage({ id: 'M3', text: '@claude hello', timestamp: NOW_SECONDS })]);

    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]?.mentionTriggered).toBeUndefined();
    expect(h.messages[0]?.senderId).toBe(PN_ID);
  });

  /**
   * Our own group messages frequently arrive with no `key.participant`, so
   * deriving the sender from the chat JID would yield the *group* — which
   * resolves to nobody and drops the message with a confusing warning.
   */
  it('resolves the sender of our own group message to the linked account', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M4', remoteJid: GROUP, text: '@claude what changed today?' })]);

    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({
      conversationId: GROUP,
      senderId: SELF_ID,
      isGroup: true,
      mentionTriggered: true,
    });
  });

  /**
   * ADR-010 still holds, and this is what keeps it holding: triggering in a
   * chat means that chat has now messaged us, so a reply is legitimate — and
   * `send()` resolves its target the ordinary way, from the inbound table.
   */
  it('makes that chat repliable, exactly like any other inbound', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M5', text: '@claude ping' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: OTHER_PN, text: 'pong' });
    expect(h.socket().sent).toMatchObject([{ jid: OTHER_PN, text: 'pong' }]);
  });

  it('does NOT make the chat repliable when the trigger is absent', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M6', text: 'see you at 8' })]);
    await new Promise((r) => setImmediate(r));

    await expect(h.channel.send({ conversationId: OTHER_PN, text: 'hi' })).rejects.toBeInstanceOf(
      WhatsAppInitiationRefused,
    );
  });

  /**
   * DEFENCE 1, extended past the self-chat. Our reply into a friend's DM comes
   * back as `fromMe` in that same chat; if the answer happened to quote the
   * trigger back, accepting it would start a loop on the owner's real number.
   */
  it('ignores the echo of its own reply even when that reply contains the trigger', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M7', text: '@claude how do people reach you?' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: OTHER_PN, text: 'they type @claude in any chat' });
    const sent = h.socket().sent.at(-1);
    if (!sent?.messageId) throw new Error('no pre-generated id');

    upsert(h, [outgoing({ id: sent.messageId, text: sent.text })]);
    await new Promise((r) => setImmediate(r));

    expect(h.messages).toHaveLength(1);
  });

  it('ignores a triggered message that predates the channel starting', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [outgoing({ id: 'M8', text: '@claude old question', timestamp: 1_600_000_000 })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  /**
   * One shared budget for every accepted `fromMe` message. A loop that bounced
   * between the self-chat and a friend's DM would otherwise get a fresh
   * allowance in each.
   */
  it('shares the inbound loop-breaker budget with the self-chat', async () => {
    const h = await harness({ selfChatMaxRepliesPerWindow: 3 }, MENTION);

    upsert(h, [
      selfMessage({ id: 'B1', text: 'one' }),
      selfMessage({ id: 'B2', text: 'two' }),
      outgoing({ id: 'B3', text: '@claude three' }),
      outgoing({ id: 'B4', text: '@claude four' }),
    ]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(3));

    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(3);
  });

  it('does nothing at all when the trigger is disabled', async () => {
    const h = await harness({}, { mention: { enabled: false, trigger: '@claude' } });
    upsert(h, [outgoing({ id: 'M9', text: '@claude what does the router do?' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  /** Fail closed: a caller with no opinion gets the old, narrower behaviour. */
  it('is off when the channel was built without a mention config', async () => {
    const h = await harness();
    upsert(h, [outgoing({ id: 'M10', text: '@claude hello' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);
  });

  it('leaves the self-chat working with no trigger', async () => {
    const h = await harness({}, MENTION);
    upsert(h, [selfMessage({ id: 'M11', text: 'what did I change today?' })]);

    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]?.mentionTriggered).toBeUndefined();
    expect(h.messages[0]?.senderId).toBe(SELF_ID);
  });
});

describe('the never-initiate invariant', () => {
  it('replies to a chat that messaged us, on the jid it messaged from', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'R1', text: 'ping' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: PN, text: 'pong' });
    expect(h.socket().sent).toMatchObject([{ jid: PN, text: 'pong', quotedId: undefined }]);
  });

  it('REFUSES to send to a chat that has never messaged us', async () => {
    const h = await harness();
    await expect(h.channel.send({ conversationId: OTHER_PN, text: 'hello stranger' })).rejects.toBeInstanceOf(
      WhatsAppInitiationRefused,
    );
    expect(h.socket().sent).toHaveLength(0);
  });

  it('audits the refusal so it is visible after the fact', async () => {
    const h = await harness();
    await expect(h.channel.send({ conversationId: OTHER_PN, text: 'nope' })).rejects.toThrow();
    await vi.waitFor(() => expect(h.store.audits.some((a) => a.kind === 'send_refused')).toBe(true));
  });

  it('refuses even when the target looks like a perfectly valid jid', async () => {
    const h = await harness();
    for (const target of [GROUP, LID, '120363099887766@newsletter', 'status@broadcast']) {
      await expect(h.channel.send({ conversationId: target, text: 'x' })).rejects.toBeInstanceOf(
        WhatsAppInitiationRefused,
      );
    }
    expect(h.socket().sent).toHaveLength(0);
  });

  it('allows a conversation recorded in the store by a previous run', async () => {
    const h = await harness();
    await h.store.saveSession(PN, 'session-1');
    await h.channel.send({ conversationId: PN, text: 'after a restart' });
    expect(h.socket().sent).toHaveLength(1);
  });

  it('still refuses a stored session whose id is not a conversational chat', async () => {
    const h = await harness();
    await h.store.saveSession('status@broadcast', 'session-2');
    await expect(h.channel.send({ conversationId: 'status@broadcast', text: 'no' })).rejects.toBeInstanceOf(
      WhatsAppInitiationRefused,
    );
    expect(h.socket().sent).toHaveLength(0);
  });

  it('counts a media-only message as contact, so a reply is still permitted', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ content: { imageMessage: {} }, id: 'P1' })]);
    await new Promise((r) => setImmediate(r));
    expect(h.messages).toHaveLength(0);

    await h.channel.send({ conversationId: PN, text: 'nice photo' });
    expect(h.socket().sent).toHaveLength(1);
  });

  it('refuses presence updates to an unknown chat instead of leaking "typing..."', async () => {
    const h = await harness();
    await h.channel.setTyping(OTHER_PN, true);
    expect(h.socket().presence).toHaveLength(0);
  });
});

describe('sending', () => {
  it('quotes the original message when asked', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'Q1' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: PN, text: 'answer', replyToMessageId: 'Q1' });
    expect(h.socket().sent[0]?.quotedId).toBe('Q1');
  });

  it('sends unquoted when the quoted message is no longer in memory', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'Q2' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.send({ conversationId: PN, text: 'answer', replyToMessageId: 'LONG-GONE' });
    expect(h.socket().sent[0]?.quotedId).toBeUndefined();
  });

  it('throws a clear error when the socket is not connected', async () => {
    const h = await harness();
    await h.channel.stop();
    await expect(h.channel.send({ conversationId: PN, text: 'x' })).rejects.toThrow(/not connected/);
  });
});

describe('typing indicator', () => {
  it('sends composing and refreshes it so it does not expire mid-answer', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'T2' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.setTyping(PN, true);
    expect(h.socket().presence).toEqual([{ jid: PN, type: 'composing' }]);

    h.runTimers();
    await vi.waitFor(() => expect(h.socket().presence.length).toBeGreaterThan(1));
    expect(h.socket().presence.every((p) => p.type === 'composing')).toBe(true);
  });

  it('stops refreshing and sends paused when switched off', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'T3' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.setTyping(PN, true);
    await h.channel.setTyping(PN, false);
    expect(h.socket().presence.at(-1)).toEqual({ jid: PN, type: 'paused' });

    const before = h.socket().presence.length;
    h.runTimers();
    await new Promise((r) => setImmediate(r));
    expect(h.socket().presence).toHaveLength(before);
  });

  it('stops typing after a reply is sent', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'T4' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    await h.channel.setTyping(PN, true);
    await h.channel.send({ conversationId: PN, text: 'done' });
    expect(h.socket().presence.at(-1)?.type).toBe('paused');
  });
});

describe('read receipts', () => {
  it('marks a message read using the original key', async () => {
    const h = await harness();
    upsert(h, [fakeMessage({ id: 'RR1' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    const inbound = h.messages[0];
    if (!inbound) throw new Error('expected an inbound message');
    await h.channel.markRead(inbound);
    expect(h.socket().read).toEqual([['RR1']]);
  });

  it('does nothing when markRead is disabled in config', async () => {
    const h = await harness({ markRead: false });
    upsert(h, [fakeMessage({ id: 'RR2' })]);
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));

    const inbound = h.messages[0];
    if (!inbound) throw new Error('expected an inbound message');
    await h.channel.markRead(inbound);
    expect(h.socket().read).toHaveLength(0);
  });
});

describe('status reporting', () => {
  it('passes the raw QR payload through untouched', async () => {
    const h = await harness();
    h.socket().emit('connection.update', { qr: '2@abc/def' });
    expect(h.statuses).toContainEqual({ kind: 'qr', data: '2@abc/def' });
  });

  it('reports connected with the linked account id', async () => {
    const h = await harness();
    h.socket().emit('connection.update', { connection: 'open' });
    expect(h.statuses).toContainEqual({ kind: 'connected', selfId: SELF_ID });
    expect(h.channel.selfId).toBe(SELF_ID);
  });
});

describe('reconnection', () => {
  function close(h: Harness, statusCode: number): void {
    const err = new Error(`boom ${statusCode}`) as Error & { output: { statusCode: number } };
    err.output = { statusCode };
    h.socket().emit('connection.update', { connection: 'close', lastDisconnect: { error: err, date: new Date() } });
  }

  it('reconnects immediately after 515 restartRequired', async () => {
    const h = await harness();
    close(h, 515);
    expect(h.statuses).toContainEqual(expect.objectContaining({ kind: 'disconnected', willReconnect: true }));
    expect(h.timers.at(-1)?.ms).toBe(0);

    h.runTimers();
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
  });

  it('backs off after 428 connectionClosed', async () => {
    const h = await harness();
    close(h, 428);
    // baseDelayMs 2000, attempt 1, random 0.5 -> 1000 + 500
    expect(h.timers.at(-1)?.ms).toBe(1500);
  });

  it('does NOT reconnect after 401 loggedOut', async () => {
    const h = await harness();
    close(h, 401);
    expect(h.statuses.some((s) => s.kind === 'logged_out')).toBe(true);
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
    await vi.waitFor(() => expect(h.lockReleased()).toBe(true));
  });

  it('emits fatal and does NOT reconnect after 403 forbidden', async () => {
    const h = await harness();
    close(h, 403);
    expect(h.statuses.some((s) => s.kind === 'fatal')).toBe(true);
    expect(h.statuses).toContainEqual(expect.objectContaining({ kind: 'disconnected', willReconnect: false }));
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
  });

  it('stops after 440 connectionReplaced instead of fighting the other client', async () => {
    const h = await harness();
    close(h, 440);
    expect(h.statuses).toContainEqual(expect.objectContaining({ kind: 'disconnected', willReconnect: false }));
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(h.statuses.some((s) => s.kind === 'fatal')).toBe(false);
  });

  it('gives up and goes fatal after maxAttempts', async () => {
    const h = await harness({ reconnect: { maxAttempts: 2, baseDelayMs: 250, maxDelayMs: 1000 } });
    close(h, 428);
    h.runTimers();
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    close(h, 428);
    h.runTimers();
    await vi.waitFor(() => expect(h.sockets).toHaveLength(3));
    close(h, 428);

    expect(h.statuses.some((s) => s.kind === 'fatal')).toBe(true);
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
  });

  it('resets the attempt counter once the connection opens', async () => {
    const h = await harness();
    close(h, 428);
    h.runTimers();
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.socket().emit('connection.update', { connection: 'open' });

    close(h, 428);
    expect(h.timers.at(-1)?.ms).toBe(1500); // attempt 1 again, not attempt 2
  });

  it('does not reconnect once stop() has been called', async () => {
    const h = await harness();
    const sock = h.socket();
    await h.channel.stop();
    sock.emit('connection.update', { connection: 'close', lastDisconnect: { error: undefined, date: new Date() } });
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(h.sockets).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  it('start() is idempotent and takes exactly one lock', async () => {
    const h = await harness();
    await h.channel.start();
    expect(h.sockets).toHaveLength(1);
  });

  it('stop() is idempotent and releases the lock', async () => {
    const h = await harness();
    await h.channel.stop();
    await h.channel.stop();
    expect(h.lockReleased()).toBe(true);
    expect(h.sockets[0]?.ended).toBe(true);
  });

  it('reports the capabilities core needs, from config', async () => {
    const h = await harness({ maxMessageLength: 1234 });
    expect(h.channel.capabilities).toEqual({
      typing: true,
      readReceipts: true,
      quotedReplies: true,
      markdown: 'whatsapp',
      maxMessageLength: 1234,
    });
    expect(h.channel.name).toBe('whatsapp');
  });
});

describe('failed start', () => {
  it('rolls back and releases the lock so a retry is possible', async () => {
    const store = new MemoryStore();
    const logger = createLogger({ level: 'silent' });
    let released = false;
    const channel = new WhatsAppChannel(
      WhatsAppConfigSchema.parse({ enabled: true }),
      { logger, store, dataDir: '/tmp/never-used' },
      {
        acquireLock: async () => ({
          path: '/tmp/never-used.pid',
          pid: 1,
          release: async () => {
            released = true;
          },
        }),
        openAuth: async () => {
          throw new Error('auth directory is not writable');
        },
        createSocket: () => makeFakeSocket(),
        fetchVersion: async () => undefined,
      },
    );

    await expect(channel.start()).rejects.toThrow(/not writable/);
    expect(released).toBe(true);
    await expect(channel.stop()).resolves.toBeUndefined();
  });
});
