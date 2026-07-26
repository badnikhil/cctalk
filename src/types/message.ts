/**
 * The channel-neutral message shapes. Everything downstream of a `Channel`
 * (core pipeline, agent runner, formatter, store) speaks only these types —
 * that is what keeps WhatsApp/Telegram/Discord interchangeable.
 */

export interface InboundMessage {
  /** Channel name, matching `Channel.name` and the config key, e.g. 'whatsapp'. */
  channel: string;
  /** Opaque per-channel chat id. Stable for the lifetime of the chat. */
  conversationId: string;
  /** Normalized, channel-prefixed sender, e.g. 'whatsapp:919XXXXXXXXX'. Matches `contacts[].id`. */
  senderId: string;
  senderDisplay?: string;
  text: string;
  isGroup: boolean;
  /** Channel-native message id. Used for dedupe and quoted replies. */
  messageId: string;
  /** Unix epoch milliseconds. */
  timestamp: number;
  /**
   * The channel admitted this message **only** because it carried the
   * configured mention trigger (`mention.trigger`, default `@claude`).
   *
   * Set by a channel for traffic it would otherwise have dropped — on WhatsApp,
   * one of the owner's own `fromMe` messages in a chat with somebody else. Core
   * reads it as "this was explicitly addressed to the bridge", which is what
   * makes the owner-only gate apply there (ADR-031). Absent/`false` means the
   * message arrived through an ordinary path and the flag says nothing.
   *
   * It is a hint about *how the message got here*, never an authorisation:
   * whether the sender may use the trigger is decided in core from the resolved
   * contact's role, never from this flag and never from an address.
   */
  mentionTriggered?: boolean;
  /** Channel-specific escape hatch — never lose data. Never log this directly. */
  raw: unknown;
}

export interface OutboundMessage {
  conversationId: string;
  text: string;
  replyToMessageId?: string;
}

/** Lifecycle signal emitted by a channel. Drives the CLI/login UX and reconnect logic. */
export type ChannelStatus =
  | { kind: 'qr'; data: string }
  | { kind: 'connecting' }
  | { kind: 'connected'; selfId?: string }
  | { kind: 'disconnected'; willReconnect: boolean; reason?: string }
  | { kind: 'logged_out'; reason?: string }
  | { kind: 'fatal'; error: string };
