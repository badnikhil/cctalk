import type { RateLimitDecision } from '../../store/Store.js';
import { checkGlobalCap, consumeGlobalCap } from '../../safety/cap.js';
import { drop, replyWith, requireContact, type Middleware, type Outcome } from '../types.js';
import { isImmediateCommand } from './shared.js';

/**
 * Stage 3 — rate limiting, per contact and for the account as a whole.
 *
 * Two budgets, one mechanism (`Store.consumeRateLimit`):
 *   - the contact's own `perMinute`/`perDay`;
 *   - `safety.globalDailyCap` under the reserved key `'global'` — a hard stop
 *     across every contact and channel, because what gets a WhatsApp number
 *     banned is total volume, not per-person volume (ADR-006).
 *
 * **Notify once, then go quiet.** The first refusal in a window explains itself;
 * every later one is silent. Repeating "you're rate limited" to someone tapping
 * send five times is itself the spam pattern we are trying to avoid.
 *
 * Both budgets are *checked* before either is *consumed*, so a message rejected
 * by the global cap does not also burn a unit of the contact's daily quota.
 */
export const RATELIMIT_STAGE = 'ratelimit';

const NOTIFY_PRUNE_AT = 200;

export function rateLimitMiddleware(): Middleware {
  /** notify-key -> timestamp until which we stay silent for that window. */
  const quietUntil = new Map<string, number>();

  const shouldNotify = (key: string, now: number, retryAfterMs: number): boolean => {
    const until = quietUntil.get(key) ?? 0;
    if (now < until) return false;
    quietUntil.set(key, now + Math.max(1000, retryAfterMs));
    if (quietUntil.size > NOTIFY_PRUNE_AT) {
      for (const [k, v] of quietUntil) if (v <= now) quietUntil.delete(k);
    }
    return true;
  };

  return {
    name: RATELIMIT_STAGE,
    async handle(ctx, next) {
      const contact = requireContact(ctx, RATELIMIT_STAGE);
      // `/stop` must work even when the contact has just burned their quota.
      if (isImmediateCommand(ctx)) return next();

      const now = ctx.now();

      const refuse = async (
        decision: RateLimitDecision,
        scope: 'contact' | 'global',
        text: string,
      ): Promise<Outcome> => {
        await ctx.store.audit({
          kind: 'rate_limited',
          channel: ctx.message.channel,
          conversationId: ctx.message.conversationId,
          senderId: contact.id,
          messageId: ctx.message.messageId,
          detail: { scope, window: decision.scope, retryAfterMs: decision.retryAfterMs },
        });
        const notifyKey = `${scope === 'global' ? 'global' : contact.id}:${decision.scope ?? 'day'}`;
        if (!shouldNotify(notifyKey, now, decision.retryAfterMs ?? 60_000)) {
          return drop(RATELIMIT_STAGE, `${scope} rate limit (already notified)`);
        }
        return replyWith(RATELIMIT_STAGE, text, { reason: `${scope} rate limit` });
      };

      const perContact = await ctx.store.checkRateLimit(contact.id, contact.rateLimit);
      if (!perContact.allowed) {
        const text =
          perContact.scope === 'minute'
            ? `Slow down a touch — I answer up to ${contact.rateLimit.perMinute} messages a minute. Try again in ${Math.ceil(
                (perContact.retryAfterMs ?? 60_000) / 1000,
              )}s.`
            : `That's my ${contact.rateLimit.perDay}-a-day limit for you. Resets at midnight.`;
        return await refuse(perContact, 'contact', text);
      }

      const global = await checkGlobalCap(ctx.store, ctx.config.safety);
      if (!global.allowed) {
        return await refuse(
          global,
          'global',
          `I've hit my daily message cap (${ctx.config.safety.globalDailyCap} across everyone). Back tomorrow.`,
        );
      }

      await ctx.store.consumeRateLimit(contact.id, contact.rateLimit);
      await consumeGlobalCap(ctx.store, ctx.config.safety);

      return next();
    },
  };
}
