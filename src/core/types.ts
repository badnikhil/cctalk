import type { AgentRunner } from '../agent/AgentRunner.js';
import type { Channel } from '../channels/Channel.js';
import type { CommandHost, CommandRegistry } from '../commands/types.js';
import type { ResolvedContact } from '../config/resolve.js';
import type { Config } from '../config/schema.js';
import type { ProjectIndexService } from '../projectindex/types.js';
import type { Pacer } from '../safety/pacer.js';
import type { Scheduler } from '../safety/delay.js';
import type { Store } from '../store/Store.js';
import type { InboundMessage } from '../types/message.js';
import type { Logger } from '../util/logger.js';
import type { Semaphore } from '../util/queue.js';
import type { DeferredQueue } from './deferred.js';
import type { Deliverer } from './deliver.js';
import type { RunRegistry } from './runs.js';

/**
 * ============================================================================
 * THE MIDDLEWARE CONTRACT
 * ============================================================================
 *
 * A middleware is `(ctx, next) => Promise<Outcome>`. It may do exactly three
 * things, and every feature this project will ever grow is one of them:
 *
 *   1. **pass through**  — `return next()`   (optionally after mutating `ctx`,
 *                                             or after wrapping the result)
 *   2. **short-circuit with a reply** — `return replyWith(STAGE, text)`
 *   3. **drop silently** — `return drop(STAGE, reason)`   (no message is sent;
 *                          this is the correct response to a stranger, ADR-002)
 *
 * Rules:
 *
 *   - `next()` must be called **at most once**. The composer throws if a
 *     middleware calls it twice, because "the chain ran twice" is otherwise a
 *     silent duplicate answer to a real person.
 *   - Never call `channel.send()`. Delivery goes through `ctx.deliver`, which is
 *     the single place that renders, chunks, paces and audits (ADR-006).
 *   - Never throw for a foreseeable condition. Return an `Outcome`. A thrown
 *     error is caught by `runPipeline`, audited and turned into a generic
 *     failure — correct for bugs, wrong for policy.
 *   - Mutate `ctx` for anything downstream needs (`ctx.contact`,
 *     `ctx.systemPromptParts`, `ctx.state`). Never rebuild it.
 *   - Order is data, declared in `middleware/index.ts` — not control flow buried
 *     in a function.
 *
 * **Adding a feature is adding a file to `middleware/` and one line to the
 * array in `middleware/index.ts`.** If a change ever requires editing an
 * existing middleware to make an unrelated feature work, the contract has been
 * broken — fix that, do not add a flag.
 */

export type Next = () => Promise<Outcome>;

export type Outcome =
  /** Stop. Send nothing at all. The default answer to anything unauthorised. */
  | { status: 'drop'; stage: string; reason: string; detail?: Record<string, unknown> }
  /** Stop and send `text`. `runPipeline` performs the delivery. */
  | { status: 'reply'; stage: string; text: string; reason?: string; paced?: boolean; quote?: boolean }
  /** Stop; this stage already delivered whatever was needed (the agent stage). */
  | { status: 'handled'; stage: string; reason?: string; detail?: Record<string, unknown> }
  /** Something broke. Produced by `runPipeline` for thrown errors. */
  | { status: 'error'; stage: string; message: string };

export function drop(stage: string, reason: string, detail?: Record<string, unknown>): Outcome {
  return { status: 'drop', stage, reason, ...(detail ? { detail } : {}) };
}

export function replyWith(
  stage: string,
  text: string,
  opts: { reason?: string; paced?: boolean; quote?: boolean } = {},
): Outcome {
  return { status: 'reply', stage, text, ...opts };
}

export function handled(stage: string, reason?: string, detail?: Record<string, unknown>): Outcome {
  return { status: 'handled', stage, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) };
}

export function failed(stage: string, message: string): Outcome {
  return { status: 'error', stage, message };
}

/**
 * Long-lived collaborators shared by every message. Kept as one object so a new
 * middleware that needs a new service does not change every call site.
 */
export interface CoreServices {
  commands: CommandRegistry;
  runner: AgentRunner;
  index: ProjectIndexService;
  runs: RunRegistry;
  pacer: Pacer;
  host: CommandHost;
  deferred: DeferredQueue;
  /** `agent.maxConcurrent`, held only around the agent run itself. */
  semaphore: Semaphore;
  scheduler: Scheduler;
  /** How long before the "still digging…" nudge. */
  nudgeAfterMs: number;
  /** How often to refresh the typing indicator. */
  typingRefreshMs: number;
}

/** Per-message state. Middleware mutate the non-readonly fields. */
export interface PipelineContext {
  readonly message: InboundMessage;
  readonly channel: Channel;
  readonly config: Config;
  readonly store: Store;
  readonly logger: Logger;
  readonly services: CoreServices;
  readonly deliver: Deliverer;
  /** Aborted on shutdown, on `/stop`, and on the wall-clock timeout. */
  readonly signal: AbortSignal;
  readonly now: () => number;
  /** `<channel>:<conversationId>` — sessions, queue lane and `/stop` all use it. */
  readonly sessionKey: string;

  /** Set by the allowlist middleware. Absent means "not authorised" — nothing after it runs. */
  contact?: ResolvedContact;
  /** Appended by middleware; joined into `AgentRequest.systemPromptAppend`. */
  readonly systemPromptParts: string[];
  /** Free-form bag so a new middleware never has to widen this interface. */
  readonly state: Map<string, unknown>;
}

export interface Middleware {
  /** Stage name: used in audit lines, logs and `Outcome.stage`. */
  readonly name: string;
  handle(ctx: PipelineContext, next: Next): Promise<Outcome>;
}

/** The composed chain. */
export type Pipeline = (ctx: PipelineContext) => Promise<Outcome>;

/**
 * Every middleware after `allowlist` runs only for a resolved contact, so this
 * narrowing helper is total in practice. It throws (rather than returning a
 * drop) because reaching it means the chain was mis-ordered — a bug, not a
 * runtime condition.
 */
export function requireContact(ctx: PipelineContext, stage: string): ResolvedContact {
  if (!ctx.contact) {
    throw new Error(
      `middleware "${stage}" ran without a resolved contact — it must be ordered after "allowlist"`,
    );
  }
  return ctx.contact;
}
