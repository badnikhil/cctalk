import { inQuietHours } from '../../config/resolve.js';
import { GLOBAL_SESSION_KEY } from '../../core/session.js';
import { checkGlobalCap } from '../../safety/cap.js';
import { formatAge, formatDuration } from '../format.js';
import type { Command, CommandContext } from '../types.js';

/**
 * `/status` — is the bridge healthy, and how much budget is left?
 *
 * Deliberately answers the questions that actually get asked when the bot goes
 * quiet: am I rate limited, is it quiet hours, is something still running, is
 * the index stale. Silence has several legitimate causes here, and guessing
 * which one is in play is miserable without this.
 */
export const statusCommand: Command = {
  name: 'status',
  aliases: ['stat', 'health'],
  description: 'Uptime, limits, session and index status',
  async run(ctx: CommandContext): Promise<string> {
    const [session, contactLimit, globalLimit, indexAge, projects] = await Promise.all([
      ctx.store.getSession(ctx.sessionKey),
      ctx.store.checkRateLimit(ctx.contact.id, ctx.contact.rateLimit),
      checkGlobalCap(ctx.store, ctx.config.safety),
      ctx.host.indexAgeMs(),
      ctx.host.projects(ctx.contact.roots),
    ]);

    const agent = ctx.host.agentInfo();
    const running = ctx.host.activeRuns();
    // Match the contact too, not just the key: a key can serve more than one
    // person (owners sharing the global session, or two allowlisted contacts in
    // one group), so keying alone would label somebody else's in-flight question
    // "(yours)" and report a timer that is not theirs.
    const mine = running.find((r) => r.key === ctx.sessionKey && r.contactId === ctx.contact.id);
    const quiet = ctx.config.defaults.quietHours;
    const shared = ctx.sessionKey === GLOBAL_SESSION_KEY;

    const lines = [
      `*cctalk* — up ${formatDuration(ctx.host.uptimeMs())}`,
      // The policy is *this contact's*, resolved for them — not the daemon
      // default. Since ADR-035 those differ, and printing the default here
      // would tell the guest they have permissions they do not have (or the
      // owner that he lacks ones he has).
      `agent: ${agent.runner} / ${agent.model} (${ctx.contact.policy}, timeout ${formatDuration(
        agent.timeoutMs,
      )})`,
      `session: ${session ? `${session.turns} turn(s), started ${formatAge(Date.now() - session.createdAt)}` : 'none yet'}${
        shared ? ' — shared with your other chats' : ''
      }`,
      `running now: ${running.length}/${agent.maxConcurrent}${mine ? ` (yours, ${formatDuration(Date.now() - mine.startedAt)})` : ''}`,
      `your limit: ${contactLimit.remainingMinute} left this minute, ${contactLimit.remainingDay} today`,
      `daily cap: ${globalLimit.remainingDay} of ${ctx.config.safety.globalDailyCap} left`,
      `projects: ${projects.length} visible, index ${formatAge(indexAge)}`,
    ];

    if (quiet.enabled) {
      const now = inQuietHours(ctx.config) ? 'ON now — answers are queued' : 'off right now';
      lines.push(`quiet hours: ${quiet.startHour}:00–${quiet.endHour}:00, ${now}`);
    }
    if (!contactLimit.allowed || !globalLimit.allowed) {
      const scope = !globalLimit.allowed ? 'daily cap' : `${contactLimit.scope} limit`;
      const retry = (!globalLimit.allowed ? globalLimit.retryAfterMs : contactLimit.retryAfterMs) ?? 0;
      lines.push(`⚠ ${scope} reached — resets in ${formatDuration(retry)}`);
    }

    return lines.join('\n');
  },
};
