import type { InboundMessage } from '../../types/message.js';
import { drop, type Middleware } from '../types.js';
import { isReplay } from './shared.js';

/**
 * Stage 1 — dedupe.
 *
 * WhatsApp replays messages on reconnect, and the daemon reconnects often. Without
 * this, every reconnect re-answers a batch of old questions — visible to the
 * contact, expensive, and precisely the repeated-identical-traffic pattern that
 * gets a number flagged (ADR-006).
 *
 * `Store.seen()` is atomic check-and-record and persists across restarts, so
 * this holds through a crash too. It runs **first**: a duplicate must not even
 * cost a rate-limit unit.
 */
export const DEDUPE_STAGE = 'dedupe';

/** `messageId` is only unique within a channel, so the key carries the channel. */
export function dedupeKey(message: InboundMessage): string {
  return `${message.channel}:${message.messageId}`;
}

export function dedupeMiddleware(): Middleware {
  return {
    name: DEDUPE_STAGE,
    async handle(ctx, next) {
      // A quiet-hours replay was already recorded when it first arrived.
      if (isReplay(ctx)) return next();

      const already = await ctx.store.seen(dedupeKey(ctx.message));
      if (!already) return next();

      await ctx.store.audit({
        kind: 'duplicate',
        channel: ctx.message.channel,
        conversationId: ctx.message.conversationId,
        senderId: ctx.message.senderId,
        messageId: ctx.message.messageId,
      });
      return drop(DEDUPE_STAGE, 'already handled');
    },
  };
}
