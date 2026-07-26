import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../../util/logger.js';
import {
  AUTH_DIR_MODE,
  AUTH_FILE_MODE,
  clearAuthState,
  ensureAuthDir,
  hardenAuthDir,
  hasExistingCreds,
  openAuthState,
} from './auth.js';

const logger = createLogger({ level: 'silent' });

let root: string;
let dir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cctalk-auth-'));
  dir = path.join(root, 'auth', 'whatsapp');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function mode(target: string): Promise<number> {
  const stat = await fs.stat(target);
  return stat.mode & 0o777;
}

describe('ensureAuthDir', () => {
  it('creates the directory 0700 regardless of umask', async () => {
    const previous = process.umask(0o000);
    try {
      await ensureAuthDir(dir);
      expect(await mode(dir)).toBe(AUTH_DIR_MODE);
    } finally {
      process.umask(previous);
    }
  });

  it('is idempotent and re-tightens a loosened directory', async () => {
    await ensureAuthDir(dir);
    await fs.chmod(dir, 0o755);
    await ensureAuthDir(dir);
    expect(await mode(dir)).toBe(AUTH_DIR_MODE);
  });
});

describe('hardenAuthDir', () => {
  it('forces every file to 0600 and the directory to 0700', async () => {
    await ensureAuthDir(dir);
    await fs.writeFile(path.join(dir, 'creds.json'), '{}', { mode: 0o644 });
    await fs.mkdir(path.join(dir, 'sub'), { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'sub', 'key.json'), '{}', { mode: 0o644 });
    await fs.chmod(dir, 0o755);

    await hardenAuthDir(dir, logger);

    expect(await mode(dir)).toBe(AUTH_DIR_MODE);
    expect(await mode(path.join(dir, 'creds.json'))).toBe(AUTH_FILE_MODE);
    expect(await mode(path.join(dir, 'sub'))).toBe(AUTH_DIR_MODE);
    expect(await mode(path.join(dir, 'sub', 'key.json'))).toBe(AUTH_FILE_MODE);
  });

  it('does not throw on a missing directory', async () => {
    await expect(hardenAuthDir(path.join(root, 'nope'), logger)).resolves.toBeUndefined();
  });
});

describe('openAuthState', () => {
  it('creates a 0700 directory and reports no prior pairing', async () => {
    const handle = await openAuthState(dir, logger);
    expect(handle.hadCredsOnDisk).toBe(false);
    expect(await mode(dir)).toBe(AUTH_DIR_MODE);
    expect(handle.state.creds.registered).toBe(false);
  });

  it('persists creds 0600 on saveCreds() and reports the prior pairing next time', async () => {
    const first = await openAuthState(dir, logger);
    await first.saveCreds();

    const credsPath = path.join(dir, 'creds.json');
    expect(await mode(credsPath)).toBe(AUTH_FILE_MODE);
    expect(await hasExistingCreds(dir)).toBe(true);

    const second = await openAuthState(dir, logger);
    expect(second.hadCredsOnDisk).toBe(true);
  });

  it('hardens a creds file that was written world-readable', async () => {
    const handle = await openAuthState(dir, logger);
    await handle.saveCreds();
    await fs.chmod(path.join(dir, 'creds.json'), 0o644);

    await openAuthState(dir, logger);
    expect(await mode(path.join(dir, 'creds.json'))).toBe(AUTH_FILE_MODE);
  });

  it('hardens files written through the key store, not just creds', async () => {
    const handle = await openAuthState(dir, logger);
    await handle.state.keys.set({ 'pre-key': { '1': { public: Buffer.from('a'), private: Buffer.from('b') } } });

    // The harden is debounced; wait for it rather than guessing.
    const keyFile = path.join(dir, 'pre-key-1.json');
    await fs.access(keyFile);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(await mode(keyFile)).toBe(AUTH_FILE_MODE);
  });
});

describe('clearAuthState', () => {
  it('removes the whole session and is safe on a missing directory', async () => {
    await openAuthState(dir, logger);
    await clearAuthState(dir);
    expect(await hasExistingCreds(dir)).toBe(false);
    await expect(clearAuthState(dir)).resolves.toBeUndefined();
  });
});
