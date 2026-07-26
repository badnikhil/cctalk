import type { ChannelStatus, InboundMessage, OutboundMessage } from '../types/message.js';

/**
 * The channel port.
 *
 * A `Channel` is a dumb transport: it turns a chat platform's events into
 * `InboundMessage` and sends `OutboundMessage` back. It performs **no**
 * allowlist checks, no rate limiting, no agent calls, no formatting decisions —
 * all of that lives in core, so every channel gets identical behaviour for free
 * and a new channel is only as much work as the platform's SDK.
 */

/**
 * What the transport can actually do. Core reads this instead of branching on
 * the channel name — e.g. the formatter picks a markdown dialect from
 * `capabilities.markdown` and the chunker uses `capabilities.maxMessageLength`.
 */
export interface ChannelCapabilities {
  typing: boolean;
  readReceipts: boolean;
  quotedReplies: boolean;
  /** Which markdown dialect `send()` expects. Drives `format/markdown.ts`. */
  markdown: 'whatsapp' | 'markdownv2' | 'html' | 'none';
  /** Hard per-message character limit of the platform. Drives `format/chunk.ts`. */
  maxMessageLength: number;
}

export interface Channel {
  /** Registry key and `InboundMessage.channel` value, e.g. 'whatsapp'. */
  readonly name: string;
  readonly capabilities: ChannelCapabilities;

  /**
   * Connect and begin emitting messages. Resolves once the channel is running
   * (not necessarily authenticated — authentication progress is reported through
   * `onStatus`, e.g. a `qr` status). Must be safe to call once per process.
   */
  start(): Promise<void>;

  /** Disconnect cleanly and stop emitting. Must be idempotent. */
  stop(): Promise<void>;

  send(msg: OutboundMessage): Promise<void>;

  /** Optional: typing indicator. Present only when `capabilities.typing`. */
  setTyping?(conversationId: string, on: boolean): Promise<void>;

  /** Optional: mark a message read. Present only when `capabilities.readReceipts`. */
  markRead?(msg: InboundMessage): Promise<void>;

  /** Register an inbound handler. Handlers must not throw; channels ignore returns. */
  onMessage(handler: (m: InboundMessage) => void): void;

  /** Register a lifecycle handler (QR codes, reconnects, fatal errors). */
  onStatus(handler: (s: ChannelStatus) => void): void;
}
