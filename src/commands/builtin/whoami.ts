import { getPolicy, PolicyError } from '../../agent/policy.js';
import { GLOBAL_SESSION_KEY } from '../../core/session.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/whoami` — how the bridge sees you.
 *
 * This is the fastest way to debug the single most common misconfiguration: a
 * `senderId` that does not match any `contacts[].id`, which by design produces
 * total silence (ADR-002). If you can run this at all, you are on the allowlist.
 *
 * It reports the **effective** roots and the **resolved** policy — the ones the
 * guard is actually handed, not the ones the config file spells. Since ADR-036
 * those agree for everyone except an owner on the shared session, whose roots
 * are the union of all owners'; the session line says which case you are in, so
 * nobody has to infer it from a root list that looks bigger than they expected.
 */
export const whoamiCommand: Command = {
  name: 'whoami',
  aliases: ['me'],
  description: 'Show who I think you are and what you may read',
  run(ctx: CommandContext): string {
    const shared = ctx.sessionKey === GLOBAL_SESSION_KEY;
    const lines = [
      `*${ctx.contact.name}* (${ctx.contact.role})`,
      `id: ${ctx.contact.id}`,
      `channel: ${ctx.message.channel}${ctx.message.isGroup ? ' (group chat)' : ''}`,
      `policy: ${ctx.contact.policy} — ${describePolicy(ctx.contact.policy)}`,
      `session: ${shared ? 'one shared by all your chats (and any other owner)' : 'your own, just this chat'}`,
      `rate limit: ${ctx.contact.rateLimit.perMinute}/min, ${ctx.contact.rateLimit.perDay}/day`,
      '',
      shared ? 'roots (shared with every owner):' : 'roots:',
      ...ctx.contact.roots.map((root, i) => `• ${root}${i === 0 ? ' (working dir)' : ''}`),
    ];
    return lines.join('\n');
  },
};

/**
 * One line about what the policy allows, from the preset itself rather than a
 * second description here that could drift from it.
 *
 * A name with no preset is a config that would fail on the next question, so
 * say that instead of pretending the policy is fine.
 */
function describePolicy(name: string): string {
  try {
    return getPolicy(name).description;
  } catch (err) {
    return err instanceof PolicyError ? 'UNKNOWN policy — questions will fail' : 'unknown';
  }
}
