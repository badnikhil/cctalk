import type { Command, CommandContext } from '../types.js';

/**
 * `/stop` — abort the run that is happening right now.
 *
 * `immediate: true` is load-bearing. Every other message for a conversation goes
 * through that conversation's serial queue; a queued `/stop` would wait for the
 * run it is cancelling to finish first, which makes it useless. The router
 * therefore dispatches immediate commands outside the queue, and the rate
 * limiter skips them — being unable to stop a runaway run because you are rate
 * limited would be exactly backwards.
 *
 * **It aborts by `sessionKey`, and a key is not always one person's (ADR-032).**
 * Two contacts share a key when they are owners on the shared session
 * (`session.scope: "global"`, ADR-036), and also when they are both allowlisted
 * in one group chat, which is true in every scope. So the abort target is
 * checked against the run's own `contactId` first: you may always cancel your
 * own run, the owner may cancel anybody's, and nobody else can kill a question
 * someone else is waiting on. When the key is yours alone the check never fires
 * and the behaviour is unchanged — there is a test asserting exactly that.
 *
 * Not `ownerOnly`: a guest must still be able to stop the run they themselves
 * started, or a slow answer pins their lane with no way out.
 */
export const stopCommand: Command = {
  name: 'stop',
  aliases: ['cancel', 'abort'],
  description: 'Cancel the answer I am working on',
  immediate: true,
  async run(ctx: CommandContext): Promise<string> {
    const run = ctx.host.activeRuns().find((r) => r.key === ctx.sessionKey);

    if (run && run.contactId !== ctx.contact.id && ctx.contact.role !== 'owner') {
      await ctx.store.audit({
        kind: 'stop_denied',
        channel: ctx.message.channel,
        conversationId: ctx.message.conversationId,
        senderId: ctx.contact.id,
        detail: { runOwner: run.contactId, key: ctx.sessionKey },
      });
      return 'That answer is for someone else — this chat shares a session with them, and only the owner can cancel another person\'s question.';
    }

    const stopped = ctx.host.abortRun(ctx.sessionKey, 'user requested /stop');
    await ctx.store.audit({
      kind: stopped ? 'run_aborted' : 'stop_noop',
      channel: ctx.message.channel,
      conversationId: ctx.message.conversationId,
      senderId: ctx.contact.id,
      ...(run && run.contactId !== ctx.contact.id ? { detail: { runOwner: run.contactId } } : {}),
    });
    return stopped ? 'Stopped. Ask me something else whenever.' : 'Nothing running right now.';
  },
};
