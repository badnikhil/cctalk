import { formatDuration, pluralize } from '../format.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/reindex` — rebuild the project index now.
 *
 * Owner-only: it walks the whole of every configured root, which is both the
 * most expensive thing a message can trigger and an easy way for a merely
 * trusted contact to keep the disk busy.
 */
export const reindexCommand: Command = {
  name: 'reindex',
  aliases: ['refresh'],
  description: 'Rescan the project directories',
  ownerOnly: true,
  async run(ctx: CommandContext): Promise<string> {
    const startedAt = Date.now();
    await ctx.reply('Rescanning your projects…');
    const projects = await ctx.host.reindex(ctx.contact.roots);
    await ctx.store.audit({
      kind: 'reindex',
      channel: ctx.message.channel,
      senderId: ctx.contact.id,
      detail: { visible: projects.length, ms: Date.now() - startedAt },
    });
    return `Indexed ${pluralize(projects.length, 'project')} you can see, in ${formatDuration(
      Date.now() - startedAt,
    )}.`;
  },
};
