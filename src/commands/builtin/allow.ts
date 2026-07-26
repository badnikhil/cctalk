import { ASSUMED_COUNTRY_CODE, defaultContactName, normalizeContactId } from '../../config/allowlist.js';
import { CONTACT_ROLES, type ContactRole } from '../../config/schema.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/allow <number> [role]` — put a number on the allowlist from chat.
 *
 * Owner-only, obviously: this command hands somebody read access to the owner's
 * projects. Every use is audited.
 *
 * The one thing this command must not do is *appear* to work. A contact id that
 * does not match the `senderId` the channel produces is deaf — the person is
 * ignored exactly as if they were a stranger, with no error anywhere — so the
 * reply always states the id that was actually added, and says out loud when a
 * country code was assumed. That turns the one silent failure mode into
 * something you catch in the same breath.
 *
 * See ADR-033 for why the entry goes in an overlay rather than the config file,
 * and why config entries win.
 */
export const allowCommand: Command = {
  name: 'allow',
  aliases: ['add'],
  description: 'Let a number talk to me (owner only)',
  usage: '/allow <number> [owner|trusted|limited]',
  ownerOnly: true,
  async run(ctx: CommandContext): Promise<string> {
    const [rawNumber, rawRole] = ctx.argv;
    if (!rawNumber) {
      return `Usage: /allow <number> [${CONTACT_ROLES.join('|')}]\nRole defaults to trusted.`;
    }

    const role = (rawRole ?? 'trusted').toLowerCase();
    if (!isRole(role)) {
      return `"${rawRole ?? ''}" is not a role. Use one of: ${CONTACT_ROLES.join(', ')}.`;
    }

    // The channel this command arrived on, so `/allow 9XXXXXXXXX` from WhatsApp
    // adds a WhatsApp contact and nobody has to type a prefix.
    const normalized = normalizeContactId(rawNumber, ctx.message.channel);
    if (!normalized) {
      return `I can't turn "${rawNumber}" into a contact id. Give me a phone number (with or without +${ASSUMED_COUNTRY_CODE}), or a full id like ${ctx.message.channel}:${ASSUMED_COUNTRY_CODE}9XXXXXXXXX.`;
    }

    const result = await ctx.host.allowlist.add({
      id: normalized.id,
      name: defaultContactName(normalized.id),
      role,
    });

    if (result.status === 'rejected') {
      await ctx.store.audit({
        kind: 'contact_allow_failed',
        channel: ctx.message.channel,
        senderId: ctx.contact.id,
        detail: { requested: normalized.id, reason: result.reason },
      });
      return `Didn't add ${normalized.id}: ${result.reason}`;
    }

    if (result.status === 'exists') {
      const where = result.entry.source === 'config' ? 'the config file' : '/allow';
      return `${normalized.id} is already on the list as *${result.entry.name}* (${result.entry.role}), from ${where}.`;
    }

    await ctx.store.audit({
      kind: 'contact_allowed',
      channel: ctx.message.channel,
      senderId: ctx.contact.id,
      detail: { added: result.entry.id, role: result.entry.role, roots: result.entry.roots },
    });

    const lines = [
      `Added *${result.entry.name}* as ${result.entry.role}.`,
      `id: ${result.entry.id}`,
    ];
    if (normalized.assumedCountryCode) {
      lines.push(
        `I assumed country code +${ASSUMED_COUNTRY_CODE} for "${rawNumber}". If that's wrong they'll just be ignored — /deny it and give me the full international form.`,
      );
    }
    lines.push(
      `They can read the same directories you can. Active now, no restart. /deny ${result.entry.id} to undo.`,
    );
    return lines.join('\n');
  },
};

function isRole(value: string): value is ContactRole {
  return (CONTACT_ROLES as readonly string[]).includes(value);
}
