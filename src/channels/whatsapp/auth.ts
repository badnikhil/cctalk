/**
 * Auth state: load, persist, and lock down.
 *
 * ## Treat `authDir` as a password
 *
 * The contents of this directory **are** a logged-in WhatsApp session. Anyone
 * who copies it can read and send messages as the user, on the user's real
 * personal number, with no further authentication and no notification. It is
 * strictly more dangerous than an SSH key, because there is no passphrase and
 * no revocation short of "Log out" on the phone.
 *
 * Therefore:
 *   - the directory is created `0700` and re-`chmod`ed on every open;
 *   - every file inside is forced to `0600`, on open and after every write;
 *   - it lives under `~/.cctalk/auth/whatsapp` (outside the repo) by default;
 *   - `.gitignore` covers the in-repo `.auth/` and `auth_info` directory names.
 */

import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { makeCacheableSignalKeyStore, useMultiFileAuthState } from 'baileys';
import type { AuthenticationState, SignalKeyStore } from 'baileys';

import type { Logger } from '../../util/logger.js';

/** Permissions we insist on. Anything looser is corrected, not just warned about. */
export const AUTH_DIR_MODE = 0o700;
export const AUTH_FILE_MODE = 0o600;

/** Baileys writes creds to this file; its presence means "we have paired before". */
const CREDS_FILE = 'creds.json';

export interface AuthHandle {
  /** Absolute path of the auth directory. */
  dir: string;
  /** Auth state with a cacheable (and permission-hardening) key store. */
  state: AuthenticationState;
  /** Wire this to `sock.ev.on('creds.update', saveCreds)`. */
  saveCreds: () => Promise<void>;
  /** True when `creds.json` already existed — i.e. this is not a first pairing. */
  hadCredsOnDisk: boolean;
}

/** `chmod 700` the directory, creating it if needed. */
export async function ensureAuthDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: AUTH_DIR_MODE });
  // mkdir's `mode` is masked by the process umask, so set it explicitly.
  await fs.chmod(dir, AUTH_DIR_MODE);
}

/** `chmod 600` every file in the auth directory. Cheap; safe to call often. */
export async function hardenAuthDir(dir: string, logger?: Logger): Promise<void> {
  try {
    await fs.chmod(dir, AUTH_DIR_MODE);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const target = path.join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            await hardenAuthDir(target, logger);
          } else if (entry.isFile()) {
            await fs.chmod(target, AUTH_FILE_MODE);
          }
        } catch (err) {
          logger?.debug({ err, target }, 'could not harden auth file permissions');
        }
      }),
    );
  } catch (err) {
    logger?.warn({ err, dir }, 'could not harden auth directory permissions');
  }
}

/** Has this directory ever completed a pairing? */
export async function hasExistingCreds(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, CREDS_FILE), fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete the session material. Used only by an explicit, user-initiated reset —
 * never automatically, because a transient error must not silently un-pair the
 * user's phone.
 */
export async function clearAuthState(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

/**
 * Wrap a `SignalKeyStore` so that any write schedules a permission re-harden.
 *
 * Baileys writes Signal key files directly through the key store, not through
 * `saveCreds`, so hardening only on `creds.update` would leave key files at
 * whatever the umask produced.
 */
function hardeningKeyStore(inner: SignalKeyStore, onWrite: () => void): SignalKeyStore {
  return {
    get: (type, ids) => inner.get(type, ids),
    set: async (data) => {
      await inner.set(data);
      onWrite();
    },
    ...(inner.clear ? { clear: () => inner.clear?.() } : {}),
  };
}

/**
 * Open (or create) the auth state for a directory.
 *
 * Wraps the raw key store with `makeCacheableSignalKeyStore` — the in-memory
 * cache in front of the file store — which is what keeps decryption from doing
 * a synchronous read per key.
 */
export async function openAuthState(dir: string, logger: Logger): Promise<AuthHandle> {
  await ensureAuthDir(dir);
  const hadCredsOnDisk = await hasExistingCreds(dir);

  const { state, saveCreds } = await useMultiFileAuthState(dir);
  await hardenAuthDir(dir, logger);

  // Key writes are debounced: an initial sync writes hundreds of pre-keys, and
  // one readdir per batch is enough. The directory itself is already 0700, so
  // the file mode is defence in depth rather than the primary control.
  let pending: NodeJS.Timeout | undefined;
  const scheduleHarden = (): void => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = undefined;
      void hardenAuthDir(dir, logger);
    }, 1000);
    pending.unref?.();
  };

  const keys = makeCacheableSignalKeyStore(hardeningKeyStore(state.keys, scheduleHarden), logger);
  const credsPath = path.join(dir, CREDS_FILE);

  return {
    dir,
    state: { creds: state.creds, keys },
    saveCreds: async () => {
      await saveCreds();
      // creds.json is the crown jewel — tighten it synchronously with the write
      // rather than a debounce later, so it is never briefly group-readable.
      try {
        await fs.chmod(credsPath, AUTH_FILE_MODE);
      } catch (err) {
        logger.debug({ err, credsPath }, 'could not harden creds.json permissions');
      }
      scheduleHarden();
    },
    hadCredsOnDisk,
  };
}
