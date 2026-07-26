/**
 * Single-instance guard (pidfile).
 *
 * ## Why this is not optional
 *
 * Two processes sharing one WhatsApp auth directory is not "slightly wasteful",
 * it is destructive: both hold the same Signal identity, both advance the same
 * ratchet state, and each write clobbers the other's keys. The observable
 * result is a `440 connectionReplaced` loop as each process kicks the other off
 * the companion-device slot, and a session that eventually decrypts nothing and
 * has to be re-paired from the phone.
 *
 * So: one pidfile, taken before the socket is created and released on `stop()`.
 * A pidfile whose pid is dead is **reclaimed, not fatal** — the daemon will be
 * `kill -9`ed eventually and must still start afterwards.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from '../../util/logger.js';

export class InstanceLockError extends Error {
  readonly lockPath: string;
  readonly holderPid: number;

  constructor(message: string, lockPath: string, holderPid: number) {
    super(message);
    this.name = 'InstanceLockError';
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

export interface InstanceLock {
  readonly path: string;
  readonly pid: number;
  /** Idempotent. Only removes the file if it still holds *our* pid. */
  release(): Promise<void>;
}

/** Is a pid live? `EPERM` counts as live — it exists, we just do not own it. */
export function isProcessAlive(pid: number, kill: (p: number, sig: 0) => void = defaultKill): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;
    return false;
  }
}

function defaultKill(pid: number, sig: 0): void {
  process.kill(pid, sig);
}

async function readPid(file: string): Promise<number | undefined> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const pid = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export interface AcquireLockOptions {
  logger?: Logger;
  /** Our pid. Injectable for tests. */
  pid?: number;
  /** Liveness probe. Injectable for tests. */
  isAlive?: (pid: number) => boolean;
  /** How many times to retry after reclaiming a stale file. */
  maxAttempts?: number;
}

/**
 * Take the lock, or throw `InstanceLockError` naming the pid that holds it.
 *
 * Uses `open(..., 'wx')` — an atomic create-if-absent — so two processes racing
 * cannot both believe they won.
 */
export async function acquireInstanceLock(
  lockPath: string,
  opts: AcquireLockOptions = {},
): Promise<InstanceLock> {
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? ((p: number) => isProcessAlive(p));
  const maxAttempts = opts.maxAttempts ?? 3;
  const logger = opts.logger;

  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let handle;
    try {
      handle = await fs.open(lockPath, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

      const holder = await readPid(lockPath);
      if (holder !== undefined && holder !== pid && isAlive(holder)) {
        throw new InstanceLockError(
          `another cctalk WhatsApp instance is already running (pid ${holder}, lock ${lockPath}). ` +
            'Two processes must never share one WhatsApp session — it corrupts the session and ' +
            'gets both kicked off with connectionReplaced. Stop the other process, or delete the ' +
            'lock file if you are certain it is stale.',
          lockPath,
          holder,
        );
      }

      logger?.warn(
        { lockPath, holder },
        holder === undefined
          ? 'reclaiming unreadable WhatsApp lock file'
          : 'reclaiming stale WhatsApp lock file (holder pid is not running)',
      );
      await fs.rm(lockPath, { force: true });
      continue;
    }

    try {
      await handle.writeFile(`${pid}\n`, 'utf8');
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }

    logger?.debug({ lockPath, pid }, 'acquired WhatsApp single-instance lock');
    return {
      path: lockPath,
      pid,
      release: async () => {
        const holder = await readPid(lockPath);
        if (holder === pid) await fs.rm(lockPath, { force: true });
      },
    };
  }

  throw new InstanceLockError(
    `could not acquire the WhatsApp single-instance lock at ${lockPath} after ${maxAttempts} attempts`,
    lockPath,
    -1,
  );
}
