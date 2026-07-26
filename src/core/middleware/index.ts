import { compose } from '../pipeline.js';
import type { Middleware, Pipeline } from '../types.js';
import { agentMiddleware, type AgentMiddlewareOptions } from './agent.js';
import { allowlistMiddleware } from './allowlist.js';
import { commandsMiddleware } from './commands.js';
import { dedupeMiddleware } from './dedupe.js';
import { mentionMiddleware } from './mention.js';
import { projectIndexMiddleware } from './projectIndex.js';
import { quietHoursMiddleware } from './quietHours.js';
import { rateLimitMiddleware } from './ratelimit.js';

/**
 * THE pipeline order. This array *is* the message-handling policy.
 *
 * Why this order, cheapest-and-most-dangerous first:
 *
 *   dedupe      a replayed message must not cost a rate-limit unit, let alone
 *               an agent run. Nothing is cheaper and nothing else is safe first.
 *   allowlist   default-deny before anything else touches the message. Every
 *               stage below may assume `ctx.contact` exists (ADR-002).
 *   mention     is this addressed to us, and may this contact address us that
 *               way? Needs `ctx.contact.role`, so it cannot precede allowlist;
 *               above ratelimit so group chatter nobody sent us costs nothing
 *               and a non-owner cannot burn the daily cap with `@claude`
 *               (ADR-031).
 *   ratelimit   bound volume before doing work. Guards the account, not just
 *               the CPU (ADR-006).
 *   quietHours  park it; do not spend anything on a message we will not answer
 *               now. Below rate limiting so a queued message still costs quota
 *               once — not twice when it is replayed.
 *   commands    cheap, local, no agent. `/stop` and `/status` must work even
 *               when the agent is wedged.
 *   index       the last thing before the expensive stage: attach the digest
 *               only for a message that is definitely going to the agent.
 *   agent       terminal. Never calls next().
 *
 * **To add a feature: write `middleware/<name>.ts` and add one line here.**
 * Nothing else in core changes. If you cannot express your feature this way,
 * say so in `agent-docs/` rather than reaching into another stage.
 */
export interface BuildPipelineOptions {
  agent?: AgentMiddlewareOptions;
  /** Extra middleware appended just before `agent` (tests, experiments). */
  extra?: Middleware[];
}

export function defaultMiddleware(opts: BuildPipelineOptions = {}): Middleware[] {
  return [
    dedupeMiddleware(),
    allowlistMiddleware(),
    mentionMiddleware(),
    rateLimitMiddleware(),
    quietHoursMiddleware(),
    commandsMiddleware(),
    projectIndexMiddleware(),
    ...(opts.extra ?? []),
    agentMiddleware(opts.agent ?? {}),
  ];
}

export function buildPipeline(opts: BuildPipelineOptions = {}): Pipeline {
  return compose(defaultMiddleware(opts));
}

export { agentMiddleware, AGENT_STAGE, NUDGE_TEXT } from './agent.js';
export { allowlistMiddleware, ALLOWLIST_STAGE } from './allowlist.js';
export { commandsMiddleware, COMMANDS_STAGE } from './commands.js';
export { dedupeMiddleware, dedupeKey, DEDUPE_STAGE } from './dedupe.js';
export { mentionMiddleware, MENTION_STAGE } from './mention.js';
export { projectIndexMiddleware, INDEX_STAGE } from './projectIndex.js';
export { quietHoursMiddleware, QUIET_HOURS_STAGE } from './quietHours.js';
export { rateLimitMiddleware, RATELIMIT_STAGE } from './ratelimit.js';
export { isImmediateCommand, isReplay, matchedCommand, REPLAY_FLAG } from './shared.js';
