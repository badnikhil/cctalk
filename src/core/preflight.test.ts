import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findExecutable, preflight, assertPreflight, PreflightError } from './preflight.js';
import { makeConfig, OWNER_ID, silentLogger } from './__tests__/fakes.js';

let tmp: string;
let binDir: string;
let exe: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cctalk-preflight-'));
  binDir = path.join(tmp, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  exe = path.join(binDir, 'fake-claude');
  await fs.writeFile(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(binDir, 'not-exec'), 'nope\n', { mode: 0o644 });
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('findExecutable', () => {
  it('finds a bare name on $PATH', async () => {
    expect(await findExecutable('fake-claude', { PATH: binDir })).toBe(exe);
  });

  it('returns undefined when it is not on $PATH', async () => {
    expect(await findExecutable('fake-claude', { PATH: '/nonexistent' })).toBeUndefined();
  });

  it('rejects a file that is not executable', async () => {
    expect(await findExecutable('not-exec', { PATH: binDir })).toBeUndefined();
  });

  it('checks an explicit path directly', async () => {
    expect(await findExecutable(exe, { PATH: '' })).toBe(exe);
    expect(await findExecutable(path.join(binDir, 'missing'), { PATH: '' })).toBeUndefined();
  });
});

describe('preflight', () => {
  it('passes for a sane config', async () => {
    const config = makeConfig({ agent: { runner: 'fake', binary: 'fake-claude' } });
    const report = await preflight(config, { env: { PATH: binDir } });
    expect(report.problems).toEqual([]);
    expect(report.binaryPath).toBe(exe);
  });

  it('refuses to start when the agent binary is missing', async () => {
    const config = makeConfig({ agent: { runner: 'fake', binary: 'definitely-not-installed' } });
    const report = await preflight(config, { env: { PATH: '/nonexistent' } });
    expect(report.problems.join('\n')).toMatch(/agent\.binary/);
  });

  it('refuses to start when a contact root does not exist', async () => {
    const config = makeConfig({
      contacts: [{ id: OWNER_ID, name: 'O', role: 'owner', roots: ['/definitely/not/here'] }],
    });
    const report = await preflight(config, { skipBinaryCheck: true });
    expect(report.problems.join('\n')).toMatch(/does not exist/);
  });

  it('refuses to start when a root is a file', async () => {
    const config = makeConfig({
      contacts: [{ id: OWNER_ID, name: 'O', role: 'owner', roots: [exe] }],
    });
    const report = await preflight(config, { skipBinaryCheck: true });
    expect(report.problems.join('\n')).toMatch(/is not a directory/);
  });

  it('refuses to start with no channel enabled', async () => {
    const config = makeConfig({ channels: { fake: { enabled: false } } });
    const report = await preflight(config, { skipBinaryCheck: true });
    expect(report.problems.join('\n')).toMatch(/no channel is enabled/);
  });

  it('warns (but starts) when a channel has no matching contact', async () => {
    const config = makeConfig({
      channels: { fake: { enabled: true }, other: { enabled: true } },
    });
    const report = await preflight(config, { skipBinaryCheck: true });
    expect(report.problems).toEqual([]);
    expect(report.warnings.join('\n')).toMatch(/channel "other"/);
  });

  it('assertPreflight throws one error listing every problem', async () => {
    const config = makeConfig({
      channels: { fake: { enabled: false } },
      contacts: [{ id: OWNER_ID, name: 'O', role: 'owner', roots: ['/definitely/not/here'] }],
    });
    await expect(assertPreflight(config, silentLogger, { skipBinaryCheck: true })).rejects.toThrow(
      PreflightError,
    );
    const err = await assertPreflight(config, silentLogger, { skipBinaryCheck: true }).then(
      () => undefined,
      (e: unknown) => (e instanceof PreflightError ? e : undefined),
    );
    expect(err?.details.length).toBeGreaterThanOrEqual(2);
  });
});
