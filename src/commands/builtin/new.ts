import { GLOBAL_SESSION_KEY } from '../../core/session.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/new` — drop the agent session for this conversation.
 *
 * Only ever clears the bridge's own mapping (ADR-004): it does not, and must
 * not, reach into the sessions the user has open on their laptop.
 *
 * **No longer owner-only, and that is a consequence of ADR-036, not a
 * relaxation.** ADR-032 made it owner-only under `session.scope: "global"` for
 * one concrete reason: there was exactly one session, so the guest typing four
 * letters wiped the owner's entire history. Since ADR-036 the shared session
 * belongs to owners only and a non-owner has their own — so `/new` from a guest
 * now clears the guest's transcript and nothing else, and refusing it would be
 * taking away the ability to reset your own conversation for no benefit at all.
 * Between owners the reset is still shared, and the reply says so rather than
 * letting the other owner discover it by watching their context vanish.
 *
 * The condition below is the session **key**, not `session.scope`: the key is
 * what decides whose transcript this is.
 */
export const newCommand: Command = {
  name: 'new',
  aliases: ['reset', 'clear', 'newchat'],
  description: 'Forget the conversation so far and start a fresh session',
  async run(ctx: CommandContext): Promise<string> {
    const shared = ctx.sessionKey === GLOBAL_SESSION_KEY;
    const existing = await ctx.store.getSession(ctx.sessionKey);
    await ctx.store.clearSession(ctx.sessionKey);
    await ctx.store.audit({
      kind: 'session_cleared',
      channel: ctx.message.channel,
      conversationId: ctx.message.conversationId,
      senderId: ctx.contact.id,
      ...(existing?.sessionId ? { sessionId: existing.sessionId } : {}),
      detail: { via: '/new', turns: existing?.turns ?? 0, shared },
    });

    if (!existing) {
      return shared
        ? 'Fresh start — there was no session to clear. Note: every owner chat shares ONE session, so /new resets it for all of them.'
        : 'Fresh start — there was no session to clear.';
    }
    return shared
      ? `Done. Forgot ${existing.turns} turn(s). Heads up: every owner chat shares ONE session, so that reset applied to all of them, not only here.`
      : `Done. Forgot ${existing.turns} turn(s); the next question starts a new session.`;
  },
};
