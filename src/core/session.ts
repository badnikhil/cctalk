import { sharesGlobalSession } from '../config/resolve.js';
import type { ContactRole, SessionScope } from '../config/schema.js';

/**
 * The conversation key.
 *
 * One string identifies a conversation everywhere it matters:
 *
 *  - `Store.getSession/saveSession` — the Claude `session_id` mapping (ADR-004)
 *  - `KeyedQueue` — the serial lane that keeps turns ordered
 *  - `RunRegistry` — what `/stop` aborts
 *
 * It must include the channel name: `conversationId` is opaque and only unique
 * *within* a channel, so `whatsapp` chat `12345` and a future `telegram` chat
 * `12345` would otherwise share one Claude session and interleave transcripts.
 *
 * The same key being both the queue lane and the session key is what guarantees
 * two processes never resume the same `session_id` concurrently.
 */
export function sessionKey(channel: string, conversationId: string): string {
  return `${channel}:${conversationId}`;
}

/**
 * The key of the one shared **owner** session under `session.scope: "global"`.
 *
 * It starts with `*`, which `CONTACT_ID_PATTERN` forbids as a channel prefix, so
 * it can never collide with a real `<channel>:<conversationId>` key however a
 * channel is named.
 */
export const GLOBAL_SESSION_KEY = '*:global';

/**
 * The key for one message, honouring the configured session scope **and the
 * sender's role**.
 *
 * `global` scope collapses to one constant for `role: 'owner'` and *only* for
 * them (ADR-036 revising ADR-030). Everyone else is keyed per chat, in every
 * scope, which is what gives a non-owner their own session, their own `claude`
 * child, their own guard environment and therefore their own roots back.
 *
 * The rule itself lives in `sharesGlobalSession()` and is called from here
 * rather than repeated, so the key and `resolveContact()`'s root widening can
 * never disagree about who is on the shared session. The role is a parameter
 * rather than something this module looks up: the caller has already resolved
 * the contact, and a second lookup here would be a second place for "who is the
 * owner" to be decided. `undefined`
 * (an unresolvable sender, dropped moments later by the allowlist stage) gets
 * the per-chat key — the narrower answer.
 *
 * Whatever this returns is also the queue lane, so the invariant "one lane per
 * session" holds by construction: two `claude` processes resuming one
 * `session_id` at once interleave into a single transcript and corrupt it for
 * good (ADR-004). Distinct keys are distinct sessions, so distinct lanes are
 * correct — and now that non-owners have their own, `agent.maxConcurrent` is
 * meaningful again instead of being pinned at an effective 1.
 */
export function sessionKeyFor(
  scope: SessionScope,
  channel: string,
  conversationId: string,
  role?: ContactRole,
): string {
  return sharesGlobalSession(scope, role)
    ? GLOBAL_SESSION_KEY
    : sessionKey(channel, conversationId);
}
