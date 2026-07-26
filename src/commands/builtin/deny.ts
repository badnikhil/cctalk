import { normalizeContactId } from '../../config/allowlist.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/deny <number>` — take a number back off the allowlist.
 *
 * Owner-only and audited, like `/allow`.
 *
 * It can only remove what `/allow` added. A contact written in the config file
 * is refused with an explanation rather than silently ignored, because "config
 * wins" is only a safe rule if it is a *visible* one (ADR-033). Removing the
 * last owner is refused too — every administrative command here is owner-only,
 * so that would be unrecoverable from chat.
 */
export const denyCommand: Command = {
  name: 'deny',
  aliases: ['remove', 'revoke'],
  description: 'Stop a number from talking to me (owner only)',
  usage: '/deny <number>',
  ownerOnly: true,
  async run(ctx: CommandContext): Promise<string> {
    const [rawNumber] = ctx.argv;
    if (!rawNumber) return 'Usage: /deny <number>\n/who lists everyone.';

    const normalized = normalizeContactId(rawNumber, ctx.message.channel);
    if (!normalized) return `I can't turn "${rawNumber}" into a contact id. /who lists the exact ids.`;

    if (normalized.id === ctx.contact.id) {
      return "That's you. I'm not going to lock you out of your own bridge.";
    }

    const result = await ctx.host.allowlist.remove(normalized.id);

    if (result.status === 'absent') {
      return `${result.id} isn't on the list. /who lists everyone.`;
    }
    if (result.status === 'refused') {
      await ctx.store.audit({
        kind: 'contact_deny_failed',
        channel: ctx.message.channel,
        senderId: ctx.contact.id,
        detail: { requested: normalized.id, reason: result.reason },
      });
      return `Didn't remove it: ${result.reason}`;
    }

    await ctx.store.audit({
      kind: 'contact_denied',
      channel: ctx.message.channel,
      senderId: ctx.contact.id,
      detail: { removed: result.entry.id, role: result.entry.role },
    });
    return `Removed *${result.entry.name}* (${result.entry.id}). They're ignored from the next message on.`;
  },
};
