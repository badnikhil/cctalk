import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { acquireInstanceLock, InstanceLockError, isProcessAlive } from './lock.js';

let dir: string;
let lockPath: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cctalk-lock-'));
  lockPath = path.join(dir, 'nested', 'whatsapp.pid');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('isProcessAlive', () => {
  it('says yes for this process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('says no for a pid that is not running', () => {
    expect(
      isProcessAlive(4242, () => {
        const err = new Error('no such process') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }),
    ).toBe(false);
  });

  it('says yes on EPERM — the process exists, we just do not own it', () => {
    expect(
      isProcessAlive(1, () => {
        const err = new Error('operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }),
    ).toBe(true);
  });

  it('rejects nonsense pids', () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
  });
});

describe('acquireInstanceLock', () => {
  it('creates the pidfile, its parent directory, and writes our pid', async () => {
    const lock = await acquireInstanceLock(lockPath, { pid: 1234 });
    expect(await fs.readFile(lockPath, 'utf8')).toBe('1234\n');
    expect(lock.path).toBe(lockPath);

    const stat = await fs.stat(lockPath);
    expect(stat.mode & 0o777).toBe(0o600);

    await lock.release();
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it('refuses when a LIVE process holds the lock', async () => {
    await acquireInstanceLock(lockPath, { pid: 1234, isAlive: () => true });
    await expect(
      acquireInstanceLock(lockPath, { pid: 5678, isAlive: () => true }),
    ).rejects.toBeInstanceOf(InstanceLockError);
  });

  it('explains why sharing a session is forbidden', async () => {
    await acquireInstanceLock(lockPath, { pid: 1234, isAlive: () => true });
    await expect(acquireInstanceLock(lockPath, { pid: 5678, isAlive: () => true })).rejects.toThrow(
      /connectionReplaced/,
    );
  });

  it('reclaims a STALE pidfile rather than treating it as fatal', async () => {
    await acquireInstanceLock(lockPath, { pid: 1234, isAlive: () => true });
    const lock = await acquireInstanceLock(lockPath, { pid: 5678, isAlive: () => false });
    expect(await fs.readFile(lockPath, 'utf8')).toBe('5678\n');
    await lock.release();
  });

  it('reclaims an unreadable / garbage pidfile', async () => {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, 'not-a-pid\n');
    const lock = await acquireInstanceLock(lockPath, { pid: 99, isAlive: () => true });
    expect(await fs.readFile(lockPath, 'utf8')).toBe('99\n');
    await lock.release();
  });

  it('reclaims a pidfile left behind by our own pid', async () => {
    await acquireInstanceLock(lockPath, { pid: 4321, isAlive: () => true });
    const lock = await acquireInstanceLock(lockPath, { pid: 4321, isAlive: () => true });
    await lock.release();
  });

  it('release() is idempotent and never deletes someone else\'s lock', async () => {
    const lock = await acquireInstanceLock(lockPath, { pid: 1234 });
    await lock.release();
    await fs.writeFile(lockPath, '9999\n');
    await lock.release();
    expect(await fs.readFile(lockPath, 'utf8')).toBe('9999\n');
  });
});
