import type { Command, CommandContext } from '../types.js';

/**
 * `/who` — the effective allowlist, and where each entry came from.
 *
 * Owner-only: it is the guest list, and reading it out to a guest tells them
 * who else is in the room.
 *
 * The source tag is the point of the command, not decoration. Two files can
 * contribute contacts and only one of them wins, so an entry whose source you
 * cannot see is an entry whose editability you have to guess at (ADR-033).
 */
export const whoCommand: Command = {
  name: 'who',
  aliases: ['contacts', 'allowlist'],
  description: 'List everyone who can talk to me (owner only)',
  ownerOnly: true,
  run(ctx: CommandContext): string {
    const entries = ctx.host.allowlist.list();
    if (entries.length === 0) return 'Nobody is on the allowlist, which should be impossible.';

    const lines = [`*Contacts* (${entries.length})`, ''];
    for (const entry of entries) {
      const source = entry.source === 'config' ? 'config file' : 'added with /allow';
      const muted = entry.enabled ? '' : ' — disabled';
      lines.push(`• *${entry.name}* (${entry.role})${muted}`);
      lines.push(`   ${entry.id} _(${source})_`);
    }

    const fromConfig = entries.filter((e) => e.source === 'config').length;
    lines.push('');
    lines.push(
      fromConfig === entries.length
        ? 'All from the config file, so /deny cannot remove any of them — edit the file and restart.'
        : 'Config-file entries always win and /deny cannot remove them; /allow entries can be removed any time.',
    );
    lines.push(`_overlay: ${ctx.host.allowlist.overlayPath}_`);
    return lines.join('\n');
  },
};
