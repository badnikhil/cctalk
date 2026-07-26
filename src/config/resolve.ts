import type {
  Config,
  ContactConfig,
  ContactRole,
  RateLimitConfig,
  SessionScope,
} from './schema.js';

/**
 * Contact resolution — the one place that decides "may this sender talk to us,
 * and under what settings?".
 *
 * Default-deny lives here: `resolveContact` returns `undefined` for anyone not
 * on the allowlist, and the caller's only correct response to `undefined` is to
 * ignore the message silently (no error reply — that would confirm the number
 * is running a bot).
 */

export interface ResolvedContact {
  id: string;
  name: string;
  role: ContactRole;
  /**
   * Directories this contact may ask about — the **effective** set.
   *
   * For an `owner` under `session.scope: "global"` this is the union of every
   * enabled *owner's* roots, because they all share one `claude` child whose
   * readable directories are fixed at spawn (ADR-036). For everybody else it is
   * exactly what the config says, in every scope. `raw.roots` always holds the
   * configured list.
   */
  roots: string[];
  /**
   * Working directory for the agent run: the first root, or the one shared
   * `session.cwd` when this contact is on the shared owner session.
   */
  cwd: string;
  policy: string;
  denyGlobs: string[];
  rateLimit: RateLimitConfig;
  maxTurns: number | undefined;
  maxBudgetUsd: number | undefined;
  /** The untouched config entry, for anything not merged above. */
  raw: ContactConfig;
}

/**
 * Union of every enabled contact's roots, sorted and de-duplicated.
 *
 * **One caller now: the project indexer.** One index covers everything and is
 * filtered per contact at digest time (ADR-024), so it has to cover every root
 * anyone might ask about.
 *
 * It used to be the effective root set of a global session as well. Since
 * ADR-036 the shared session belongs to owners only, so that job moved to
 * `ownerRoots()` — do not reach for this one when you mean "what may the shared
 * session read".
 */
export function unionRoots(config: Config): string[] {
  const roots = new Set<string>();
  for (const contact of config.contacts) {
    if (!contact.enabled) continue;
    for (const root of contact.roots) roots.add(root);
  }
  return [...roots].sort();
}

/**
 * Union of every enabled **owner's** roots — the effective root set of the one
 * shared session under `session.scope: "global"` (ADR-036).
 *
 * Non-owners are not in it, which is the whole point of the revision: their own
 * `roots` isolate them again because they are on their own session and their own
 * `claude` child.
 */
export function ownerRoots(config: Config): string[] {
  const roots = new Set<string>();
  for (const contact of config.contacts) {
    if (!contact.enabled || contact.role !== 'owner') continue;
    for (const root of contact.roots) roots.add(root);
  }
  return [...roots].sort();
}

/**
 * Does a contact with this role share the one global session?
 *
 * `session.scope: "global"` means **one session across every chat belonging to
 * an owner** — not one session for the whole daemon (ADR-036 revising ADR-030).
 * Everyone else is keyed per chat exactly as in `per-chat` scope.
 *
 * **This is the only place that rule is written.** `sessionKeyFor()` calls it to
 * pick the key, `resolveContact()` calls it to decide whether to widen `roots`,
 * and everything downstream asks the *key* (`ctx.sessionKey ===
 * GLOBAL_SESSION_KEY`) rather than re-deriving it a third time. Two copies of
 * "who is on the shared session" is one copy too many: the day they disagree,
 * a contact is resolved with one set of roots and served by a session with
 * another.
 *
 * It takes the scope rather than the whole `Config` so `core/session.ts` — which
 * only ever has the scope — can use the same function instead of its own `&&`.
 */
export function sharesGlobalSession(scope: SessionScope, role: ContactRole | undefined): boolean {
  return scope === 'global' && role === 'owner';
}

/**
 * Working directory of the one global session: `session.cwd` if set, else the
 * first root of the first enabled `owner` contact.
 *
 * `undefined` is unreachable in validated config — `ConfigSchema` refuses a
 * `global` scope it cannot resolve a cwd for — but callers must still handle it
 * rather than assert.
 */
export function globalSessionCwd(config: Config): string | undefined {
  if (config.session.cwd !== undefined) return config.session.cwd;
  const owner = config.contacts.find((c) => c.enabled && c.role === 'owner' && c.roots.length > 0);
  return owner?.roots[0];
}

/**
 * The permission policy preset name for one contact, resolved exactly like
 * `roots` is: most specific wins (ADR-035).
 *
 *   1. `contacts[].policy`        — explicit, per person, authoritative
 *   2. `defaults.policyByRole[r]` — declarative, per role
 *   3. `defaults.policy`          — the floor, `readonly` unless changed
 *
 * The order matters in one direction that is worth stating: a config with no
 * `policyByRole` block resolves every role to `defaults.policy`, so upgrading
 * the code can never hand anybody a shell they did not ask for. There is a test
 * that says exactly that, and it is a security test, not a style one.
 *
 * The name is *not* validated here — `getPolicy()` in the runner owns the list
 * of presets, and `assertKnownPolicies()` checks the config against it once at
 * startup so a typo is a boot error rather than a mystery mid-conversation.
 */
export function resolvePolicyName(config: Config, contact: ContactConfig): string {
  if (contact.policy !== undefined) return contact.policy;
  const byRole = config.defaults.policyByRole?.[contact.role];
  if (byRole !== undefined) return byRole;
  return config.defaults.policy;
}

/**
 * The policy the shared session runs under: the first enabled owner's.
 *
 * Only the boot-time priming turn needs this — every real turn resolves the
 * policy from the contact who sent it, and the persistent runner keys its
 * children by policy so two owners with different policies get different
 * children rather than one of them inheriting the other's permissions. Two such
 * owners are a configuration worth warning about, not a correctness problem,
 * and `warnGlobalSessionScope()` does the warning.
 */
export function globalSessionPolicy(config: Config): string {
  const owner = config.contacts.find((c) => c.enabled && c.role === 'owner');
  return owner ? resolvePolicyName(config, owner) : config.defaults.policy;
}

/** Distinct policies the enabled owners resolve to, sorted. Normally one. */
export function ownerPolicyNames(config: Config): string[] {
  const names = new Set<string>();
  for (const contact of config.contacts) {
    if (contact.enabled && contact.role === 'owner') names.add(resolvePolicyName(config, contact));
  }
  return [...names].sort();
}

/** Every distinct policy name the config can produce, sorted. For validation. */
export function configuredPolicyNames(config: Config): string[] {
  const names = new Set<string>([config.defaults.policy]);
  for (const value of Object.values(config.defaults.policyByRole ?? {})) {
    if (typeof value === 'string') names.add(value);
  }
  for (const contact of config.contacts) {
    if (contact.enabled) names.add(resolvePolicyName(config, contact));
  }
  return [...names].sort();
}

/** One contact whose configured roots are narrower than the effective set. */
export interface RootWidening {
  contactId: string;
  name: string;
  /** What the config says this contact may read. */
  configured: string[];
  /** What they can actually read, because the session is shared. */
  effective: string[];
  /** Roots they gained that their own config does not list. */
  added: string[];
}

/**
 * **Owners** whose `roots` are widened by `session.scope: "global"`.
 *
 * The security-relevant consequence of a shared session: the guard's
 * `CCTALK_ROOTS` is fixed in the child process's environment at spawn time, and
 * one child serves every owner — so per-turn root enforcement is not available
 * *between owners* and their effective set is the union of theirs (ADR-036).
 *
 * Non-owners are never listed, because since ADR-036 they are never widened:
 * they get their own session, their own child, and their own configured roots.
 *
 * Empty in `per-chat` scope, and empty in `global` scope when every enabled
 * owner already has identical roots.
 */
export function rootWidenings(config: Config): RootWidening[] {
  if (config.session.scope !== 'global') return [];
  const effective = ownerRoots(config);
  const widened: RootWidening[] = [];
  for (const contact of config.contacts) {
    if (!contact.enabled || contact.role !== 'owner') continue;
    const configured = [...contact.roots].sort();
    const own = new Set(configured);
    const added = effective.filter((root) => !own.has(root));
    if (added.length === 0) continue;
    widened.push({ contactId: contact.id, name: contact.name, configured, effective, added });
  }
  return widened;
}

/** Everyone who can reach the daemon, in config order. */
export function contactRoster(config: Config): Array<{ name: string; role: ContactRole; id: string }> {
  return config.contacts
    .filter((c) => c.enabled)
    .map((c) => ({ name: c.name, role: c.role, id: c.id }));
}

/**
 * The cast of the one shared session — enabled **owners** only, in config order.
 *
 * This is what the multi-party system prompt describes. It must not be the full
 * roster: since ADR-036 a non-owner cannot reach the shared session at all, and
 * telling the model that a guest might speak next would be describing a
 * conversation that cannot happen.
 */
export function globalSessionRoster(
  config: Config,
): Array<{ name: string; role: ContactRole; id: string }> {
  return contactRoster(config).filter((c) => c.role === 'owner');
}

/**
 * Merge `defaults` with the contact's own overrides.
 * Returns `undefined` when the sender is unknown or explicitly disabled.
 *
 * **The shared-session widening happens here, and only for owners.**
 * `session.scope: "global"` puts every *owner* chat on one `claude` child whose
 * readable directories are fixed when it spawns, so an owner's effective roots
 * are the union of all owners' (ADR-036). Returning per-contact roots that the
 * child does not actually enforce would make every caller — the agent stage,
 * the project digest, `/whoami`, `/projects` — quietly lie about what a contact
 * can see. Resolution is the one place that decides "under what settings?", so
 * it happens here and nowhere else. The untouched config entry is still
 * available as `raw`.
 *
 * A non-owner is never widened, in any scope: their session is their own, so
 * narrowing their `roots` isolates them, which is what the field looks like it
 * should do and now does.
 */
export function resolveContact(config: Config, senderId: string): ResolvedContact | undefined {
  const contact = config.contacts.find((c) => c.id === senderId);
  if (!contact || !contact.enabled) return undefined;

  const shared = sharesGlobalSession(config.session.scope, contact.role);
  const roots = shared ? ownerRoots(config) : [...contact.roots];
  const cwd = shared ? (globalSessionCwd(config) ?? roots[0]) : roots[0];
  // `roots` is `.min(1)` in the schema, so this is unreachable in validated config.
  if (cwd === undefined) return undefined;

  return {
    id: contact.id,
    name: contact.name,
    role: contact.role,
    roots,
    cwd,
    policy: resolvePolicyName(config, contact),
    denyGlobs: contact.denyGlobs ?? config.defaults.denyGlobs,
    rateLimit: contact.rateLimit ?? config.defaults.rateLimit,
    maxTurns: config.defaults.maxTurns,
    maxBudgetUsd: config.defaults.maxBudgetUsd,
    raw: contact,
  };
}

/** Channel prefix of a contact/sender id, e.g. `whatsapp:919...` -> `whatsapp`. */
export function channelOf(id: string): string {
  const idx = id.indexOf(':');
  return idx === -1 ? id : id.slice(0, idx);
}

/** Contacts belonging to one channel. */
export function contactsForChannel(config: Config, channel: string): ContactConfig[] {
  return config.contacts.filter((c) => channelOf(c.id) === channel);
}

/** Channel names that are present *and* enabled in config. */
export function enabledChannels(config: Config): string[] {
  return Object.entries(config.channels)
    .filter(([, block]) => block.enabled)
    .map(([name]) => name);
}

/**
 * Is `at` inside the configured quiet window? Handles windows that wrap past
 * midnight (e.g. 23 -> 7). Evaluated in the host's local time.
 */
export function inQuietHours(config: Config, at: Date = new Date()): boolean {
  const { enabled, startHour, endHour } = config.defaults.quietHours;
  if (!enabled) return false;
  const hour = at.getHours();
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}
