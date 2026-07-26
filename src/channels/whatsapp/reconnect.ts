/**
 * Reconnection policy: *when* to reconnect, and — more importantly — when to stop.
 *
 * A WhatsApp bridge that reconnects unconditionally is the single worst thing
 * you can do to an account. Some close codes mean "the network hiccuped"; some
 * mean "this account is restricted" or "you were logged out on the phone", and
 * retrying those hammers WhatsApp's servers with a rejected handshake every few
 * seconds — which is precisely the signal their anti-automation systems watch.
 *
 * Pure functions; no timers, no socket. Unit-tested in `reconnect.test.ts`.
 */

import { DisconnectReason } from 'baileys';

export type DisconnectDecision =
  /** Transient. Reconnect after `delayMs` (0 == right now). */
  | { action: 'reconnect'; immediate: boolean; code: number | undefined; reason: string }
  /** The phone unlinked us. Creds are dead; require a deliberate re-pair. */
  | { action: 'logged_out'; code: number | undefined; reason: string }
  /** Another instance took the companion slot. Stop; do not fight it. */
  | { action: 'stop'; code: number | undefined; reason: string }
  /** Unrecoverable, and retrying makes it worse. Stop and shout. */
  | { action: 'fatal'; code: number | undefined; reason: string };

/**
 * Pull the HTTP-ish status code Baileys packs into the `Boom` error it attaches
 * to `lastDisconnect.error`.
 *
 * Read structurally rather than with `instanceof Boom`: that would make
 * `@hapi/boom` a direct dependency of ours purely for a type test, and would
 * silently return `undefined` if npm ever hoisted two copies of it — turning a
 * `loggedOut` into "unknown, keep reconnecting", which is the exact failure we
 * cannot afford.
 */
export function statusCodeOf(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'output' in error) {
    const output = (error as { output?: unknown }).output;
    if (output && typeof output === 'object' && 'statusCode' in output) {
      const code = (output as { statusCode?: unknown }).statusCode;
      if (typeof code === 'number') return code;
    }
  }
  return undefined;
}

/**
 * Map a close reason to an action.
 *
 * | code | name                | action                                        |
 * | ---- | ------------------- | --------------------------------------------- |
 * | 515  | restartRequired     | reconnect **immediately** (normal after pairing)|
 * | 428  | connectionClosed    | reconnect with backoff                         |
 * | 408  | connectionLost/timedOut | reconnect with backoff                     |
 * | 500  | badSession          | reconnect with backoff, loudly                 |
 * | 503  | unavailableService  | reconnect with backoff                         |
 * | 401  | loggedOut           | **stop** — creds are dead, re-pair by hand     |
 * | 403  | forbidden           | **stop, fatal** — can mean an account restriction |
 * | 440  | connectionReplaced  | **stop** — someone else has the slot           |
 * | 411  | multideviceMismatch | **stop, fatal** — retrying cannot fix it       |
 */
export function classifyDisconnect(error: unknown): DisconnectDecision {
  const code = statusCodeOf(error);

  switch (code) {
    case DisconnectReason.restartRequired:
      return {
        action: 'reconnect',
        immediate: true,
        code,
        reason: 'restart required (515) — normal right after pairing',
      };

    case DisconnectReason.loggedOut:
      return {
        action: 'logged_out',
        code,
        reason:
          'logged out (401) — this device was unlinked from the phone. ' +
          'Run `npm run login` and scan the QR again; reconnecting would only fail.',
      };

    case DisconnectReason.forbidden:
      return {
        action: 'fatal',
        code,
        reason:
          'forbidden (403) — WhatsApp refused this connection. This can indicate an account ' +
          'restriction or ban. NOT reconnecting: retrying makes it worse. Check WhatsApp on the ' +
          'phone before starting cctalk again.',
      };

    case DisconnectReason.connectionReplaced:
      return {
        action: 'stop',
        code,
        reason:
          'connection replaced (440) — another client took this companion-device slot. ' +
          'Not reconnecting: two clients fighting over one session corrupts it. ' +
          'Check for a second cctalk process or another WhatsApp Web session.',
      };

    case DisconnectReason.multideviceMismatch:
      return {
        action: 'fatal',
        code,
        reason:
          'multi-device mismatch (411) — the account is not set up for multi-device. ' +
          'Reconnecting cannot fix this; re-pair from the phone.',
      };

    case DisconnectReason.badSession:
      return {
        action: 'reconnect',
        immediate: false,
        code,
        reason:
          'bad session (500) — the session file may be corrupt. Reconnecting once; if this ' +
          'repeats, delete the auth directory and re-pair with `npm run login`.',
      };

    case DisconnectReason.connectionClosed:
      return { action: 'reconnect', immediate: false, code, reason: 'connection closed (428)' };

    case DisconnectReason.timedOut:
      return { action: 'reconnect', immediate: false, code, reason: 'connection lost/timed out (408)' };

    case DisconnectReason.unavailableService:
      return { action: 'reconnect', immediate: false, code, reason: 'service unavailable (503)' };

    default:
      return {
        action: 'reconnect',
        immediate: false,
        code,
        reason: code === undefined ? 'connection closed (no status code)' : `connection closed (${code})`,
      };
  }
}

export interface BackoffOptions {
  baseDelayMs: number;
  maxDelayMs: number;
  /** Injectable RNG for deterministic tests. */
  random?: () => number;
}

/**
 * Exponential backoff with jitter.
 *
 * `attempt` is 1-based. The delay doubles up to `maxDelayMs`, then half of it is
 * replaced by uniform jitter: `delay/2 + random()*delay/2`. Jitter matters
 * because without it every reconnect after a WhatsApp-side blip lands in the
 * same millisecond, which looks like exactly what it is — a machine.
 */
export function backoffDelayMs(attempt: number, opts: BackoffOptions): number {
  const random = opts.random ?? Math.random;
  const n = Math.max(1, Math.floor(attempt));
  const uncapped = opts.baseDelayMs * 2 ** (n - 1);
  const capped = Math.min(opts.maxDelayMs, Number.isFinite(uncapped) ? uncapped : opts.maxDelayMs);
  return Math.round(capped / 2 + random() * (capped / 2));
}
