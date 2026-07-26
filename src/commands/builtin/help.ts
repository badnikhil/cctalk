import { isOwnerOnly } from '../registry.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/help` — generated from the registry, never hardcoded.
 *
 * A hardcoded help string rots the first time someone adds a command and
 * forgets to update it. Building it from `registry.list()` means registering a
 * command *is* documenting it. Owner-only commands are hidden from everyone
 * else, so `/help` never advertises a capability the asker cannot use.
 */
export const helpCommand: Command = {
  name: 'help',
  aliases: ['commands', 'h'],
  description: 'Show what I can do',
  run(ctx: CommandContext): string {
    const isOwner = ctx.contact.role === 'owner';
    // `isOwnerOnly` and not `command.ownerOnly`: the rule may be conditional on
    // config (`/new` under a global session), and what /help advertises must be
    // exactly what dispatchCommand will run.
    const visible = ctx.registry.list().filter((c) => isOwner || !isOwnerOnly(c, ctx.config));

    const lines = ['*cctalk* — ask me about your code.', ''];
    for (const command of visible) {
      const usage = command.usage ?? `/${command.name}`;
      const owner = isOwnerOnly(command, ctx.config) ? ' _(owner)_' : '';
      lines.push(`${usage} — ${command.description}${owner}`);
    }
    lines.push('');
    // Say what this contact's policy actually allows. "read-only" printed to
    // someone running under `full` is worse than saying nothing: they would
    // stop asking for the thing the policy was widened to give them.
    lines.push(
      ctx.contact.policy === 'readonly'
        ? 'Anything else you send is a question: I read your projects (read-only) and answer.'
        : 'Anything else you send is a request: I can read, run and change things in your projects.',
    );
    // Only advertise a command to someone who can actually run it — an
    // `ownerOnly` rule may be conditional, so a footer promising one could lie.
    lines.push(
      visible.some((c) => c.name === 'new')
        ? 'Follow-ups keep the same session — /new starts fresh.'
        : 'Follow-ups keep the same session.',
    );
    return lines.join('\n');
  },
};
