/**
 * WhatsApp message shape -> plain text.
 *
 * Pure functions, no socket, no I/O — this is the part of a channel that
 * historically gets things wrong, so it is isolated and exhaustively tested in
 * `extract.test.ts`.
 *
 * ## The two traps
 *
 * 1. **Text lives in many places.** `conversation` for a plain message,
 *    `extendedTextMessage.text` when there is a quote/link preview/mention, and
 *    `caption` on image/video/document messages.
 * 2. **Wrapper types nest the real content one level deeper.**
 *    `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`,
 *    `viewOnceMessageV2Extension`, `documentWithCaptionMessage`,
 *    `editedMessage`, ... A naive `msg.message.conversation` reads `undefined`
 *    for every disappearing-message chat. Baileys' `extractMessageContent()`
 *    peels those (verified present in baileys@7.0.0-rc13), so we always call it
 *    first and work on the result.
 *
 * A message with no text at all (a bare photo, a sticker, an audio note) yields
 * `''`. The channel drops those rather than sending an empty prompt to the
 * agent — but it still counts the chat as "has messaged us", because a human
 * really did.
 */

import { extractMessageContent, getContentType } from 'baileys';
import type { WAMessageContent } from 'baileys';

export interface ExtractedMessage {
  /** The message's text, trimmed. `''` when the message carries none. */
  text: string;
  /** Content type after unwrapping, e.g. `'imageMessage'`. `undefined` if unknown. */
  type: string | undefined;
  /** True when an ephemeral / view-once / document-with-caption wrapper was peeled. */
  unwrapped: boolean;
}

const EMPTY: ExtractedMessage = { text: '', type: undefined, unwrapped: false };

/** `null`-tolerant string coercion: protobuf optional fields are `string | null`. */
function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Pull the text out of one already-unwrapped message content object.
 * Split out so the wrapper-peeling and the field-reading are separately testable.
 */
export function textOfContent(content: WAMessageContent | null | undefined): string {
  if (!content) return '';

  // Plain text.
  if (typeof content.conversation === 'string') return content.conversation;

  // Text with a quote, a link preview, or mentions.
  if (content.extendedTextMessage) return str(content.extendedTextMessage.text);

  // Media captions. A media message with no caption is legitimately empty.
  if (content.imageMessage) return str(content.imageMessage.caption);
  if (content.videoMessage) return str(content.videoMessage.caption);
  if (content.documentMessage) return str(content.documentMessage.caption);
  if (content.ptvMessage) return str(content.ptvMessage.caption);

  // Interactive replies: the user tapped something, and the label is what they
  // meant to say. Cheap to support and otherwise indistinguishable from silence.
  if (content.buttonsResponseMessage) {
    return str(content.buttonsResponseMessage.selectedDisplayText);
  }
  if (content.templateButtonReplyMessage) {
    return str(content.templateButtonReplyMessage.selectedDisplayText);
  }
  if (content.listResponseMessage) return str(content.listResponseMessage.title);

  return '';
}

/**
 * Peel any wrapper types, then read the text.
 *
 * @param content `msg.message` straight off a Baileys `WAMessage`.
 */
export function extractMessage(content: WAMessageContent | null | undefined): ExtractedMessage {
  if (!content) return EMPTY;

  const inner = extractMessageContent(content);
  if (!inner) return { text: '', type: getContentType(content), unwrapped: false };

  return {
    text: textOfContent(inner).trim(),
    type: getContentType(inner),
    unwrapped: inner !== content,
  };
}

/** Convenience wrapper: just the text. */
export function extractText(content: WAMessageContent | null | undefined): string {
  return extractMessage(content).text;
}

/**
 * Normalize `messageTimestamp` to Unix **milliseconds**.
 *
 * Protobuf `uint64` arrives as a `number` on small values and as a Long-like
 * object (`{ low, high, toNumber() }`) on large ones. Neither is milliseconds:
 * WhatsApp sends **seconds**. Falls back to `now` for a missing/garbage value so
 * a message is never dated to 1970.
 */
export function timestampMs(
  messageTimestamp: unknown,
  now: () => number = () => Date.now(),
): number {
  const seconds = toFiniteNumber(messageTimestamp);
  if (seconds === undefined || seconds <= 0) return now();
  return Math.round(seconds * 1000);
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (value && typeof value === 'object' && 'toNumber' in value) {
    const toNumber = (value as { toNumber: unknown }).toNumber;
    if (typeof toNumber === 'function') {
      const parsed: unknown = toNumber.call(value);
      return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  return undefined;
}

/**
 * The sender's self-chosen display name, if WhatsApp sent one.
 * Never trusted for identity — it is attacker-controlled — only shown in logs.
 */
export function displayNameOf(pushName: unknown): string | undefined {
  const name = str(pushName).trim();
  return name.length > 0 ? name : undefined;
}
