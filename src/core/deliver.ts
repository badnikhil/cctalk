import type { Channel } from '../channels/Channel.js';
import { chunkMessage } from '../format/chunk.js';
import { renderMarkdown } from '../format/markdown.js';
import type { Pacer } from '../safety/pacer.js';
import type { Store } from '../store/Store.js';
import type { InboundMessage } from '../types/message.js';
import type { Logger } from '../util/logger.js';

/**
 * Outbound delivery — the **only** path from core to a channel.
 *
 * Everything a reply must go through lives here exactly once:
 *   render markdown for this channel's dialect → chunk to its length limit →
 *   randomised pre-reply delay → send → randomised inter-chunk delay → audit.
 *
 * No middleware, command or runner ever calls `channel.send()` itself, which is
 * why no code path can accidentally skip the anti-ban pacing (ADR-006) or send
 * WhatsApp a 9000-character message.
 */

export interface ReplyOptions {
  /**
   * Apply the safety delays. Default true. The only legitimate `false` is a
   * message that is itself a *reaction to elapsed time* (the "still digging…"
   * nudge), where an extra 4-second pause would be absurd.
   */
  paced?: boolean;
  /** Quote the triggering message on the first chunk, when the channel supports it. */
  quote?: boolean;
  /** Audit kind. Defaults to 'outbound'. */
  auditKind?: string;
}

export interface Deliverer {
  /** Render, chunk, pace and send. Resolves to the number of chunks sent. */
  reply(text: string, opts?: ReplyOptions): Promise<number>;
  /** Chunks sent for this message so far. */
  readonly chunksSent: number;
}

export interface ChannelDelivererOptions {
  channel: Channel;
  message: InboundMessage;
  pacer: Pacer;
  store: Store;
  logger: Logger;
  signal?: AbortSignal;
  senderId?: string;
}

export class ChannelDeliverer implements Deliverer {
  readonly #channel: Channel;
  readonly #message: InboundMessage;
  readonly #pacer: Pacer;
  readonly #store: Store;
  readonly #logger: Logger;
  readonly #signal: AbortSignal | undefined;
  #chunksSent = 0;

  constructor(opts: ChannelDelivererOptions) {
    this.#channel = opts.channel;
    this.#message = opts.message;
    this.#pacer = opts.pacer;
    this.#store = opts.store;
    this.#logger = opts.logger;
    this.#signal = opts.signal;
  }

  get chunksSent(): number {
    return this.#chunksSent;
  }

  async reply(text: string, opts: ReplyOptions = {}): Promise<number> {
    const paced = opts.paced ?? true;
    const capabilities = this.#channel.capabilities;
    const rendered = renderMarkdown(text, capabilities.markdown);
    const chunks = chunkMessage(rendered, { limit: capabilities.maxMessageLength });
    if (chunks.length === 0) return 0;

    if (paced) await this.#pacer.beforeReply(this.#signal);

    let sent = 0;
    for (const [index, chunk] of chunks.entries()) {
      // A shutdown or /stop between chunks stops the send; what is already out
      // stays out (we cannot unsend), but we do not keep typing into the void.
      if (this.#signal?.aborted && index > 0) break;
      if (index > 0 && paced) await this.#pacer.betweenChunks(this.#signal);

      const quoteThis = index === 0 && (opts.quote ?? false) && capabilities.quotedReplies;
      await this.#channel.send({
        conversationId: this.#message.conversationId,
        text: chunk,
        ...(quoteThis ? { replyToMessageId: this.#message.messageId } : {}),
      });
      sent += 1;
      this.#chunksSent += 1;
    }

    await this.#store.audit({
      kind: opts.auditKind ?? 'outbound',
      channel: this.#message.channel,
      conversationId: this.#message.conversationId,
      senderId: this.#message.senderId,
      messageId: this.#message.messageId,
      detail: { chunks: sent, chars: rendered.length, paced },
    });
    this.#logger.debug(
      { conversationId: this.#message.conversationId, chunks: sent, chars: rendered.length },
      'reply delivered',
    );

    return sent;
  }
}
