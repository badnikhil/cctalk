/**
 * JID classification and normalization.
 *
 * Pure functions only — no socket, no I/O — so every branch is unit-testable.
 *
 * ## Why this file exists
 *
 * WhatsApp identifiers are no longer "the phone number @ s.whatsapp.net".
 * Under WhatsApp's phone-number-hiding privacy features a chat can be addressed
 * by a **LID** (`<opaque digits>@lid`) instead of a **PN**
 * (`<E.164 digits>@s.whatsapp.net`), for 1:1 chats *and* for group participants.
 * Baileys therefore ships the counterpart identifier alongside the primary one:
 *
 * | chat kind | primary          | counterpart          |
 * | --------- | ---------------- | -------------------- |
 * | 1:1       | `key.remoteJid`  | `key.remoteJidAlt`   |
 * | group     | `key.participant`| `key.participantAlt` |
 *
 * When `key.addressingMode === 'lid'` the primary is the LID and the alt is the
 * PN; when it is `'pn'` the primary is the PN and the alt is the LID. Either
 * way, *one of the pair* is the phone number — which is what the allowlist in
 * `config.contacts[].id` is written against.
 *
 * Consequently: **never** classify a JID with `.endsWith('@s.whatsapp.net')`.
 * Use the Baileys predicates re-exported through the helpers below.
 */

import {
  isHostedLidUser,
  isHostedPnUser,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  jidDecode,
  jidEncode,
  jidNormalizedUser,
} from 'baileys';

/** The `<channel>:` prefix every `senderId` from this channel carries. */
export const SENDER_PREFIX = 'whatsapp:';

/**
 * Marker inserted for a sender we could only identify by LID. A LID is an
 * opaque numeric id from a *different* namespace than a phone number, so
 * emitting it as bare digits could collide with a real number in the allowlist.
 * `whatsapp:lid:123...` splits on the first `:` exactly like any other contact
 * id (see `CONTACT_ID_PATTERN` in `src/config/schema.ts`), so it is still a
 * legal allowlist entry — just an explicitly different namespace.
 */
export const LID_SENDER_PREFIX = `${SENDER_PREFIX}lid:`;

export type ChatKind =
  /** A 1:1 chat with a person (PN- or LID-addressed). */
  | 'dm'
  /** A group chat (`@g.us`). */
  | 'group'
  /** The status/stories pseudo-chat (`status@broadcast`). */
  | 'status'
  /** A broadcast list (`@broadcast`, but not status). */
  | 'broadcast'
  /** A channel/newsletter (`@newsletter`). */
  | 'newsletter'
  /** Anything else, including malformed input. */
  | 'unknown';

/**
 * Classify a JID. Order matters: `status@broadcast` also matches
 * `isJidBroadcast`, so it has to be tested first.
 */
export function classifyChat(jid: string | null | undefined): ChatKind {
  if (typeof jid !== 'string' || jid.length === 0) return 'unknown';
  if (isJidStatusBroadcast(jid)) return 'status';
  if (isJidGroup(jid)) return 'group';
  if (isJidNewsletter(jid)) return 'newsletter';
  if (isJidBroadcast(jid)) return 'broadcast';
  // `isPhoneNumberJid` also covers the legacy `@c.us` form, which Baileys'
  // `isPnUser` does not — and which `jidNormalizedUser` happily rewrites to
  // `@s.whatsapp.net`. Missing it here would silently drop those chats.
  if (isPhoneNumberJid(jid) || isLidJid(jid)) return 'dm';
  return 'unknown';
}

/**
 * Chats this channel will read from and reply into: real conversations only.
 *
 * Status posts, broadcast lists and newsletters are excluded on purpose — see
 * the "never look like a bot" invariant in `./index.ts`. Automating any of them
 * is exactly the behaviour WhatsApp's anti-automation systems look for.
 */
export function isConversationalChat(jid: string | null | undefined): boolean {
  const kind = classifyChat(jid);
  return kind === 'dm' || kind === 'group';
}

/** True for a 1:1 chat JID in either addressing mode. */
export function isDirectChat(jid: string | null | undefined): boolean {
  return classifyChat(jid) === 'dm';
}

/** True for a group chat JID. */
export function isGroupChat(jid: string | null | undefined): boolean {
  return classifyChat(jid) === 'group';
}

/**
 * Strip the device suffix and canonicalise the server (`@c.us` -> `@s.whatsapp.net`).
 * Returns `undefined` rather than Baileys' empty string on unparsable input.
 */
export function normalizeJid(jid: string | null | undefined): string | undefined {
  if (typeof jid !== 'string' || jid.length === 0) return undefined;
  const normalized = jidNormalizedUser(jid);
  return normalized === '' ? undefined : normalized;
}

/** The numeric user part of a JID (no device, no agent), or `undefined`. */
export function jidDigits(jid: string | null | undefined): string | undefined {
  if (typeof jid !== 'string' || jid.length === 0) return undefined;
  const decoded = jidDecode(jid);
  const user = decoded?.user;
  if (typeof user !== 'string') return undefined;
  const digits = user.replace(/\D/g, '');
  return digits.length > 0 ? digits : undefined;
}

/** Is this JID the phone-number form? (`@s.whatsapp.net`, `@c.us`, `@hosted`) */
export function isPhoneNumberJid(jid: string | null | undefined): boolean {
  if (typeof jid !== 'string') return false;
  return Boolean(isPnUser(jid)) || Boolean(isHostedPnUser(jid)) || jid.endsWith('@c.us');
}

/** Is this JID the privacy-preserving LID form? (`@lid`, `@hosted.lid`) */
export function isLidJid(jid: string | null | undefined): boolean {
  if (typeof jid !== 'string') return false;
  return Boolean(isLidUser(jid)) || Boolean(isHostedLidUser(jid));
}

/**
 * A sender as Baileys reports it: the primary JID plus the counterpart JID that
 * Baileys resolves for us (`remoteJidAlt` for 1:1, `participantAlt` for groups).
 */
export interface SenderJids {
  primary?: string | null | undefined;
  alt?: string | null | undefined;
}

/** Pick the phone-number JID out of a (primary, alt) pair, if either is one. */
export function pickPhoneNumberJid({ primary, alt }: SenderJids): string | undefined {
  if (isPhoneNumberJid(primary)) return normalizeJid(primary);
  if (isPhoneNumberJid(alt)) return normalizeJid(alt);
  return undefined;
}

/** Pick the LID JID out of a (primary, alt) pair, if either is one. */
export function pickLidJid({ primary, alt }: SenderJids): string | undefined {
  if (isLidJid(primary)) return normalizeJid(primary);
  if (isLidJid(alt)) return normalizeJid(alt);
  return undefined;
}

/**
 * Normalize a sender to the `senderId` the allowlist is written against.
 *
 * - phone number known  -> `whatsapp:919XXXXXXXXX`   (preferred, always used when available)
 * - LID only            -> `whatsapp:lid:1234567890` (explicitly a different namespace)
 * - neither             -> `undefined` (caller must drop the message)
 *
 * The PN form is preferred unconditionally so that the same human always
 * produces the same `senderId`, whichever addressing mode WhatsApp happens to
 * use for a given message.
 */
export function toSenderId(sender: SenderJids): string | undefined {
  const pn = jidDigits(pickPhoneNumberJid(sender));
  if (pn) return `${SENDER_PREFIX}${pn}`;
  const lid = jidDigits(pickLidJid(sender));
  if (lid) return `${LID_SENDER_PREFIX}${lid}`;
  return undefined;
}

/**
 * Every `senderId` this sender could legitimately be written as, best first.
 * Used only to tell the user which id to put in their allowlist.
 */
export function senderIdCandidates(sender: SenderJids): string[] {
  const out: string[] = [];
  const pn = jidDigits(pickPhoneNumberJid(sender));
  if (pn) out.push(`${SENDER_PREFIX}${pn}`);
  const lid = jidDigits(pickLidJid(sender));
  if (lid) out.push(`${LID_SENDER_PREFIX}${lid}`);
  return out;
}

/** The JID pair identifying who *sent* a message, group-aware. */
export function senderJidsOf(key: {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  participant?: string | null;
  participantAlt?: string | null;
}): SenderJids {
  // In a group the chat JID is the group; the human is `participant`.
  if (isGroupChat(key.remoteJid)) {
    return { primary: key.participant, alt: key.participantAlt };
  }
  return { primary: key.remoteJid, alt: key.remoteJidAlt };
}

/**
 * The opaque, stable per-chat id core uses.
 *
 * It is deliberately a **sendable JID string**: `send()` never has to parse or
 * reconstruct anything, and there is no code path that can turn an arbitrary
 * phone number into a conversation (see the never-initiate invariant).
 *
 * For a 1:1 chat the PN form is preferred so the id does not change when
 * WhatsApp flips a chat between PN and LID addressing mid-conversation.
 */
export function conversationIdFor(key: {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
}): string | undefined {
  const remote = key.remoteJid;
  if (typeof remote !== 'string' || remote.length === 0) return undefined;
  if (!isDirectChat(remote)) return normalizeJid(remote);
  return pickPhoneNumberJid({ primary: remote, alt: key.remoteJidAlt }) ?? normalizeJid(remote);
}

/**
 * The `senderId` of the logged-in account, from `sock.user`.
 * Reported on `{ kind: 'connected' }` so the CLI can show which account paired.
 */
export function selfSenderId(user: {
  id?: string | null;
  lid?: string | null;
  phoneNumber?: string | null;
}): string | undefined {
  return toSenderId({ primary: user.phoneNumber ?? user.id, alt: user.lid ?? user.id });
}

/**
 * Every normalized JID that identifies the logged-in account.
 *
 * `sock.user.id` carries a **device suffix** (`919XXXXXXXXX:12@s.whatsapp.net`)
 * which no `remoteJid` ever has, so the raw value can never be compared
 * directly — `jidNormalizedUser` (via `normalizeJid`) strips it. All three
 * fields are included because the account is addressable in either mode: `id`
 * is "lid or jid, preferred", `phoneNumber` is the PN form and `lid` the LID
 * form, and WhatsApp may present the self-chat under either one.
 *
 * Returns an empty set when `sock.user` is not populated yet — callers must
 * treat that as "we do not know who we are", never as "this is not us".
 */
export function selfJidSet(
  user:
    | { id?: string | null; lid?: string | null; phoneNumber?: string | null }
    | null
    | undefined,
): ReadonlySet<string> {
  const out = new Set<string>();
  if (!user) return out;
  for (const candidate of [user.id, user.phoneNumber, user.lid]) {
    if (!isDirectChat(candidate)) continue;
    const normalized = normalizeJid(candidate);
    if (normalized) out.add(normalized);
  }
  return out;
}

/**
 * Is this chat the linked account's own "Message yourself" chat?
 *
 * Checked against **both** halves of the (primary, alt) pair, because the
 * self-chat presents under whichever addressing mode WhatsApp picked: a
 * LID-addressed self-chat carries the PN in `remoteJidAlt`, and vice versa.
 *
 * An empty `selfJids` (socket not connected yet) is always `false`: not knowing
 * our own identity must never let a chat be *mistaken* for the self-chat.
 */
export function isSelfChatJid(chat: SenderJids, selfJids: ReadonlySet<string>): boolean {
  if (selfJids.size === 0) return false;
  for (const candidate of [chat.primary, chat.alt]) {
    // A group can never be the self-chat, and `@g.us` cannot collide with a
    // user JID — but check explicitly rather than relying on that.
    if (!isDirectChat(candidate)) continue;
    const normalized = normalizeJid(candidate);
    if (normalized && selfJids.has(normalized)) return true;
  }
  return false;
}

/**
 * Build the PN JID for a set of digits.
 *
 * Deliberately **not** exported from `./index.ts` and deliberately never called
 * on a value that came from outside an inbound message: turning a phone number
 * into a JID is the one operation that would let this channel message a
 * stranger. It exists solely so `--pairing-code` can build the JID for the
 * account *we ourselves* are logging in as.
 */
export function phoneNumberToJid(digits: string): string {
  const clean = digits.replace(/\D/g, '');
  return jidEncode(clean, 's.whatsapp.net');
}
