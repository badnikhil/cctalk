import type { AgentRequest, AgentRunner } from '../agent/AgentRunner.js';
import { buildSystemPromptAppend } from '../agent/prompt.js';
import {
  globalSessionCwd,
  globalSessionPolicy,
  globalSessionRoster,
  ownerPolicyNames,
  ownerRoots,
  resolvePolicyName,
  rootWidenings,
} from '../config/resolve.js';
import type { Config } from '../config/schema.js';
import type { Store } from '../store/Store.js';
import type { Logger } from '../util/logger.js';
import { GLOBAL_SESSION_KEY } from './session.js';

/**
 * Boot-time concerns of `session.scope: "global"` (ADR-030).
 *
 * Two of them, both deliberately loud and both isolated here so the pipeline
 * stages stay ignorant of session scope beyond one `if`:
 *
 *  1. **The roots warning.** The shared session is one `claude` child for every
 *     *owner*, and the guard's `CCTALK_ROOTS` is baked into that child's
 *     environment when it spawns — so between owners the effective set is the
 *     union of theirs. Non-owners are on their own sessions and keep their own
 *     roots (ADR-036). Neither half should be discovered by reading source.
 *  2. **Priming.** The user asked for the session to exist when the app starts,
 *     not to be created by the first message. Failure here is never fatal — it
 *     falls back to exactly the old lazy behaviour.
 */

/**
 * Log what the shared session actually is: whose it is, what it can read, and
 * which owners' configured roots the union widened.
 *
 * Returns the lines it logged so the wording is testable without a log sink.
 * Empty in `per-chat` scope — there is nothing to warn about.
 *
 * The wording is load-bearing. Under ADR-030 this said "every contact"; that is
 * now false and a stale warning is worse than none, because it would tell an
 * operator that narrowing a guest's `roots` is pointless when it is in fact the
 * thing that isolates them.
 */
export function warnGlobalSessionScope(config: Config, logger: Logger): string[] {
  if (config.session.scope !== 'global') return [];

  const effective = ownerRoots(config);
  const widened = rootWidenings(config);
  const others = config.contacts.filter((c) => c.enabled && c.role !== 'owner');
  const lines: string[] = [
    `session.scope is "global": ONE Claude session is shared by every chat belonging to an ` +
      `"owner" contact. Its roots are the union of all enabled owners' roots: ` +
      `[${effective.join(', ')}], and every owner turn is visible to whoever asks next. ` +
      `Contacts who are not owners get their own per-chat session and their own configured roots.`,
  ];

  for (const w of widened) {
    lines.push(
      `${w.name} (${w.contactId}): configured [${w.configured.join(', ')}], ` +
        `effective [${w.effective.join(', ')}] — owners share one session, so narrowing ` +
        `this owner's \`roots\` does not isolate them from the other owners.`,
    );
  }

  const ownerPolicies = ownerPolicyNames(config);
  if (ownerPolicies.length > 1) {
    lines.push(
      `the enabled owners do not agree on a policy (${ownerPolicies.join(', ')}). They share one ` +
        `session, so each turn runs under its own sender's policy in a separate \`claude\` child ` +
        `and the process is replaced whenever the policy changes. Nobody inherits anybody else's ` +
        `permissions, but give them one policy unless you meant this.`,
    );
  }

  for (const contact of others) {
    lines.push(
      `${contact.name} (${contact.id}, ${contact.role}): own session, own roots ` +
        `[${[...contact.roots].sort().join(', ')}], policy "${resolvePolicyName(config, contact)}" — ` +
        `not on the shared session and cannot see what the owner asked.`,
    );
  }

  logger.warn(
    {
      scope: 'global',
      sharedBy: 'owner',
      effectiveRoots: effective,
      widenedOwners: widened.map((w) => ({ id: w.contactId, added: w.added })),
      separateSessions: others.map((c) => ({ id: c.id, role: c.role })),
    },
    lines[0],
  );
  for (const line of lines.slice(1)) logger.warn(line);

  return lines;
}

export interface PrimeGlobalSessionOptions {
  config: Config;
  store: Store;
  runner: AgentRunner;
  logger: Logger;
  /** Aborted on shutdown. */
  signal?: AbortSignal;
  /** Wall-clock cap for the priming turn. Default 60 s. */
  timeoutMs?: number;
}

/**
 * The priming turn. Short, answerable without a single tool call, and worded so
 * that a stray reply reaching a human would be self-explanatory rather than
 * alarming.
 */
export const PRIMING_PROMPT =
  'The chat bridge just started. This is a setup turn, not a question from anyone — ' +
  'no user is waiting on it. Reply with exactly: ready';

/**
 * Create the one shared session before the first real message needs it.
 *
 * Resolves to the session id (existing or freshly minted), or `undefined` when
 * there was nothing to do or it did not work out. It never throws: every failure
 * path leaves the session to be created lazily by the first message, which is
 * the `per-chat` behaviour that has always worked.
 *
 * The caller runs this inside `Router.runInLane(GLOBAL_SESSION_KEY, …)` so a
 * message arriving mid-priming queues behind it instead of minting a second
 * session for the same key.
 */
export async function primeGlobalSession(opts: PrimeGlobalSessionOptions): Promise<string | undefined> {
  const { config, store, runner, logger } = opts;
  if (config.session.scope !== 'global') return undefined;

  const existing = await store.getSession(GLOBAL_SESSION_KEY);
  if (existing?.sessionId) {
    logger.info({ sessionId: existing.sessionId, turns: existing.turns }, 'resuming the shared session');
    return existing.sessionId;
  }

  // Owner roots, owner policy, owner roster: this session belongs to the owners
  // and nobody else can reach it, so priming it with anything wider would spawn
  // a child whose guard environment does not match the turns it will serve.
  const roots = ownerRoots(config);
  const cwd = globalSessionCwd(config) ?? roots[0];
  if (cwd === undefined || roots.length === 0) {
    logger.warn('cannot prime the shared session: no enabled owner has a root directory');
    return undefined;
  }

  const policy = globalSessionPolicy(config);
  const request: AgentRequest = {
    prompt: PRIMING_PROMPT,
    cwd,
    roots,
    policy,
    systemPromptAppend: buildSystemPromptAppend({
      multiParty: { roster: globalSessionRoster(config) },
      roots,
      readOnly: policy === 'readonly',
    }),
    maxTurns: 1,
  };

  const controller = new AbortController();
  const onAbort = (): void => controller.abort('shutting down');
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort('priming timed out'), opts.timeoutMs ?? 60_000);
  if (typeof timer.unref === 'function') timer.unref();

  let sessionId: string | undefined;
  try {
    for await (const event of runner.run(request, controller.signal)) {
      if (event.type === 'session' || event.type === 'done') {
        if (event.sessionId !== '' && event.sessionId !== sessionId) {
          sessionId = event.sessionId;
          await store.saveSession(GLOBAL_SESSION_KEY, sessionId, { cwd });
        }
      }
      if (event.type === 'error') {
        logger.warn({ error: event.message }, 'priming the shared session failed');
      }
    }
  } catch (err) {
    logger.warn({ err }, 'priming the shared session threw; it will be created on the first message');
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }

  if (sessionId === undefined) {
    logger.warn('no shared session was created at boot; the first message will create one');
    return undefined;
  }

  await store.audit({
    kind: 'session_primed',
    sessionId,
    detail: { key: GLOBAL_SESSION_KEY, cwd, roots },
  });
  logger.info({ sessionId, cwd }, 'shared session ready');
  return sessionId;
}
