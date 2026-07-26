import { hasMention, stripMention } from '../../util/mention.js';
import { drop, requireContact, type Middleware } from '../types.js';
import { isReplay } from './shared.js';

/**
 * Stage 3 — the `@claude` mention gate (ADR-031).
 *
 * The owner wanted one addressing token that works from **any** chat:
 *
 *   > "if i use @claude the message should be sent to claude as the owner.
 *   >  make sure only my usage is processed"
 *   > "@claude should be universal. doesnt matter who im texting"
 *
 * The rule set this implements, in full:
 *
 * | chat                          | trigger | who may trigger |
 * | ----------------------------- | ------- | --------------- |
 * | the owner's self-chat         | none    | owner           |
 * | any other DM (with anyone)    | @claude | **owner only**  |
 * | any group                     | @claude | **owner only**  |
 * | a non-owner's DM to the bridge| none    | that contact    |
 *
 * ## Why the gate is here and not in the channel
 *
 * The channel gets a say, but it cannot be the whole answer. On WhatsApp the
 * owner's message in a friend's DM is `fromMe`, and the channel drops those by
 * default — so *something* transport-side has to notice the trigger, or the
 * message never becomes an `InboundMessage` at all. But a channel must not
 * decide **who** may use the trigger: that is the resolved contact's `role`,
 * which only exists after `allowlist` has run, and deriving "is this the owner"
 * from a JID instead would put an identity check in the transport layer where
 * it can neither be reused by the console channel nor audited consistently.
 *
 * So the split is: the channel answers "did this text address the bridge?" for
 * traffic it would otherwise drop, and marks the message `mentionTriggered`.
 * This stage answers "was a trigger required, and may **this contact** use
 * one?" — from `ctx.contact.role`, never from an address.
 *
 * ## Placement
 *
 * Directly after `allowlist` (it needs `ctx.contact`) and before `ratelimit`:
 * group chatter that was never addressed to the bridge must not consume
 * anybody's quota, and a non-owner hammering `@claude` in a group must not be
 * able to burn the daily cap.
 *
 * ## What a refusal looks like
 *
 * Nothing. Every refusal is a `drop`, so a non-owner typing `@claude` in a
 * group gets no reply, no typing indicator and no agent run — the same
 * treatment a stranger gets from `allowlist` (ADR-002), and for the same
 * reason: a bot that answers "you may not do that" in a group chat has just
 * announced itself to everyone in it.
 */
export const MENTION_STAGE = 'mention';

export function mentionMiddleware(): Middleware {
  return {
    name: MENTION_STAGE,
    async handle(ctx, next) {
      const contact = requireContact(ctx, MENTION_STAGE);
      const { enabled, trigger } = ctx.config.mention;

      // Off: exactly the pre-ADR-031 behaviour, in core and in the channel.
      if (!enabled) return next();

      // A quiet-hours replay was gated — and stripped — when it first arrived.
      // Re-running the gate would drop it for lacking the very trigger this
      // stage removed. Same reasoning as `dedupe`, which skips replays too.
      if (isReplay(ctx)) return next();

      const isOwner = contact.role === 'owner';
      const mentioned = hasMention(ctx.message.text, trigger);

      // A trigger is required in a group (anyone can be in one, and untargeted
      // chatter is not a question for us), and wherever the channel tells us
      // the trigger is the only reason this message exists at all.
      const required = ctx.message.isGroup || ctx.message.mentionTriggered === true;

      if (required) {
        if (!mentioned) {
          await ctx.store.audit({
            kind: 'mention_missing',
            channel: ctx.message.channel,
            conversationId: ctx.message.conversationId,
            senderId: contact.id,
            messageId: ctx.message.messageId,
            detail: { isGroup: ctx.message.isGroup, trigger },
          });
          return drop(MENTION_STAGE, `not addressed to ${trigger}`);
        }

        // THE HARD GATE. `role`, from the resolved contact — never the JID,
        // never `fromMe`, never the channel's flag.
        if (!isOwner) {
          ctx.logger.info(
            { senderId: contact.id, role: contact.role, isGroup: ctx.message.isGroup },
            'refusing a mention trigger from a non-owner',
          );
          await ctx.store.audit({
            kind: 'mention_denied',
            channel: ctx.message.channel,
            conversationId: ctx.message.conversationId,
            senderId: contact.id,
            messageId: ctx.message.messageId,
            detail: { role: contact.role, isGroup: ctx.message.isGroup, trigger },
          });
          return drop(MENTION_STAGE, 'the mention trigger is owner-only');
        }
      }

      // Strip for the owner, always — in the self-chat too, because the trigger
      // is universal and the model should read the question, not the
      // addressing. Never strip for anyone else: for them `@claude` is ordinary
      // content ("what does @claude mean in the config?"), and mangling it
      // would corrupt a real question to make a token tidy.
      if (mentioned && isOwner) {
        ctx.message.text = stripMention(ctx.message.text, trigger);
      }

      return next();
    },
  };
}
