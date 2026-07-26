import { resolveContact } from '../../config/resolve.js';
import { drop, type Middleware } from '../types.js';

/**
 * Stage 2 — the allowlist. Default deny, **silent** (ADR-002).
 *
 * The bot lives on the user's real personal number, which receives messages from
 * everyone they know plus spam. An unknown sender gets *no reply at all* — not
 * "you are not authorized", not an error, nothing. Any reply confirms to a
 * stranger (or a scanner) that this number runs an automated agent, which
 * invites probing and is a ban vector.
 *
 * The decision itself is `resolveContact()` in `config/resolve.ts` — one
 * implementation of the policy, reused here rather than reimplemented. Every
 * drop is audited: silence to the sender, never silence in the log.
 */
export const ALLOWLIST_STAGE = 'allowlist';

export function allowlistMiddleware(): Middleware {
  return {
    name: ALLOWLIST_STAGE,
    async handle(ctx, next) {
      const contact = resolveContact(ctx.config, ctx.message.senderId);

      if (!contact) {
        await ctx.store.audit({
          kind: 'denied',
          channel: ctx.message.channel,
          conversationId: ctx.message.conversationId,
          senderId: ctx.message.senderId,
          messageId: ctx.message.messageId,
          detail: { reason: 'not on the allowlist', isGroup: ctx.message.isGroup },
        });
        ctx.logger.info(
          { senderId: ctx.message.senderId, channel: ctx.message.channel },
          'ignoring message from unknown sender',
        );
        return drop(ALLOWLIST_STAGE, 'sender is not on the allowlist');
      }

      ctx.contact = contact;
      ctx.logger.debug({ contact: contact.id, role: contact.role }, 'contact resolved');
      return next();
    },
  };
}
