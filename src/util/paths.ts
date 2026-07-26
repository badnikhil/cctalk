import os from 'node:os';
import path from 'node:path';

/**
 * Expand a leading `~` (and `~/...`) to the current user's home directory.
 *
 * Only a *leading* tilde is expanded; `~` elsewhere in the string is left alone
 * so that paths like `/tmp/backup~1` are not mangled. Everything else is
 * returned untouched, including already-absolute and relative paths.
 */
export function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

/** Expand `~` and resolve to an absolute path (relative to `base`, default cwd). */
export function resolvePath(input: string, base: string = process.cwd()): string {
  return path.resolve(base, expandHome(input));
}

/**
 * Root directory for all cctalk runtime state (sessions, dedupe, audit log).
 * Override with `CCTALK_HOME` — tests rely on this to stay out of the real home.
 */
export function cctalkHome(): string {
  const override = process.env['CCTALK_HOME'];
  if (override && override.trim() !== '') return resolvePath(override);
  return path.join(os.homedir(), '.cctalk');
}

/** Default path of the JSON state file used by the `jsonFile` store. */
export function defaultStatePath(): string {
  return path.join(cctalkHome(), 'state.json');
}

/** Default path of the append-only audit log (JSON Lines). */
export function defaultAuditPath(): string {
  return path.join(cctalkHome(), 'audit.jsonl');
}

/** Default parent directory for per-channel credential/session material. */
export function defaultAuthRoot(): string {
  return path.join(cctalkHome(), 'auth');
}

/**
 * Default path of the permission-guard decision log (JSON Lines).
 *
 * Separate from the audit log because `hooks/guard.mjs` runs inside the `claude`
 * child, not in the daemon, and the CLI does not forward a hook's stderr. A file
 * is the only channel the daemon can read a denial back from — without one, a
 * blocked read of someone's `.env` leaves no trace anywhere. `$CCTALK_GUARD_LOG`
 * overrides it.
 */
export function defaultGuardLogPath(): string {
  return process.env['CCTALK_GUARD_LOG'] ?? path.join(cctalkHome(), 'guard.jsonl');
}
