import { inQuietHours } from '../../config/resolve.js';
import { drop, requireContact, type Middleware } from '../types.js';
import { isImmediateCommand } from './shared.js';

/**
 * Stage 4 — quiet hours.
 *
 * **Queue, do not answer, and do not drop.** The question is real and came from
 * someone on the allowlist, so throwing it away loses information; answering it
 * at 04:00 wakes the user and produces exactly the round-the-clock traffic
 * profile that looks automated (ADR-006). So it is parked and replayed when the
 * window closes — see `core/deferred.ts` and `Router.releaseDeferred()`.
 *
 * `/stop` is exempt: cancelling a run is not outbound traffic.
 */
export const QUIET_HOURS_STAGE = 'quietHours';

export function quietHoursMiddleware(): Middleware {
  return {
    name: QUIET_HOURS_STAGE,
    async handle(ctx, next) {
      const contact = requireContact(ctx, QUIET_HOURS_STAGE);
      if (!ctx.config.defaults.quietHours.enabled) return next();
      if (!inQuietHours(ctx.config, new Date(ctx.now()))) return next();
      if (isImmediateCommand(ctx)) return next();

      await ctx.services.deferred.push(ctx.message);
      await ctx.store.audit({
        kind: 'deferred',
        channel: ctx.message.channel,
        conversationId: ctx.message.conversationId,
        senderId: contact.id,
        messageId: ctx.message.messageId,
        detail: {
          queued: ctx.services.deferred.size(),
          until: ctx.config.defaults.quietHours.endHour,
        },
      });
      ctx.logger.info(
        { contact: contact.id, queued: ctx.services.deferred.size() },
        'quiet hours: message queued',
      );

      return drop(QUIET_HOURS_STAGE, 'quiet hours — queued for later', { queued: true });
    },
  };
}
