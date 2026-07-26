import { formatAge } from '../format.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/projects` — what this contact can ask about.
 *
 * Reads the same index that feeds the system-prompt digest, filtered by the same
 * per-contact roots, so what the human sees here is exactly what Claude is told
 * exists. An optional argument filters by substring.
 */
export const projectsCommand: Command = {
  name: 'projects',
  aliases: ['ls', 'repos'],
  description: 'List the projects I can see for you',
  usage: '/projects [filter]',
  async run(ctx: CommandContext): Promise<string> {
    const filter = ctx.args.toLowerCase();
    const all = await ctx.host.projects(ctx.contact.roots);
    const projects = filter
      ? all.filter((p) => p.name.toLowerCase().includes(filter) || p.path.toLowerCase().includes(filter))
      : all;

    if (projects.length === 0) {
      if (all.length > 0) return `No project matches "${ctx.args}". ${all.length} indexed in total.`;
      return `No projects indexed under: ${ctx.contact.roots.join(', ')}\nTry /reindex if that looks wrong.`;
    }

    const lines = [`*Projects* (${projects.length}${filter ? ` matching "${ctx.args}"` : ''})`, ''];
    for (const project of projects.slice(0, 30)) {
      const bits: string[] = [];
      if (project.stack.length > 0) bits.push(project.stack.slice(0, 4).join(', '));
      if (project.git?.branch) bits.push(project.git.branch);
      if (project.git?.lastCommitAt) bits.push(formatAge(Date.now() - project.git.lastCommitAt));
      lines.push(`• *${project.name}*${bits.length > 0 ? ` — ${bits.join(' · ')}` : ''}`);
      if (project.summary) lines.push(`   ${project.summary}`);
    }
    if (projects.length > 30) lines.push(`… and ${projects.length - 30} more`);

    const age = await ctx.host.indexAgeMs();
    lines.push('', `_index built ${formatAge(age)}; /reindex to refresh_`);
    return lines.join('\n');
  },
};
