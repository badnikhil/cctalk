import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, parseConfig, stripJsonc } from './load.js';
import { resolveContact, inQuietHours, enabledChannels } from './resolve.js';

const MINIMAL = {
  channels: { whatsapp: { enabled: true } },
  contacts: [{ id: 'whatsapp:919XXXXXXXXX', name: 'Nikhil', role: 'owner', roots: ['~/projects'] }],
};

describe('stripJsonc', () => {
  it('removes line and block comments but preserves offsets', () => {
    const input = '{\n  // a comment\n  "a": 1, /* block */\n  "b": 2\n}';
    const out = stripJsonc(input);
    expect(out).toHaveLength(input.length);
    expect(JSON.parse(out)).toEqual({ a: 1, b: 2 });
  });

  it('does not touch // inside strings', () => {
    const input = '{ "url": "https://example.com/x", "n": 1 }';
    expect(JSON.parse(stripJsonc(input))).toEqual({ url: 'https://example.com/x', n: 1 });
  });

  it('handles escaped quotes inside strings', () => {
    const input = '{ "q": "she said \\"hi\\" // not a comment" }';
    expect(JSON.parse(stripJsonc(input))).toEqual({ q: 'she said "hi" // not a comment' });
  });

  it('removes trailing commas in objects and arrays', () => {
    const input = '{ "a": [1, 2, 3, ], "b": { "c": 1, }, }';
    expect(JSON.parse(stripJsonc(input))).toEqual({ a: [1, 2, 3], b: { c: 1 } });
  });

  it('keeps newlines so line numbers stay correct', () => {
    const input = '{\n// x\n// y\n"a":1\n}';
    expect(stripJsonc(input).split('\n')).toHaveLength(input.split('\n').length);
  });
});

describe('parseConfig', () => {
  it('fills in every default', () => {
    const config = parseConfig(MINIMAL);
    expect(config.agent.runner).toBe('claude-cli');
    expect(config.agent.model).toBe('sonnet');
    expect(config.agent.timeoutMs).toBe(180_000);
    expect(config.agent.maxConcurrent).toBe(2);
    expect(config.defaults.policy).toBe('readonly');
    expect(config.defaults.rateLimit).toEqual({ perMinute: 4, perDay: 100 });
    expect(config.defaults.quietHours.enabled).toBe(false);
    expect(config.defaults.denyGlobs).toContain('**/.env*');
    expect(config.safety.globalDailyCap).toBe(300);
    expect(config.contacts[0]?.enabled).toBe(true);
  });

  it('expands ~ in paths', () => {
    const config = parseConfig({
      ...MINIMAL,
      channels: { whatsapp: { enabled: true, authDir: '~/.cctalk/auth/whatsapp' } },
    });
    expect(config.channels['whatsapp']?.authDir).toBe(
      path.join(os.homedir(), '.cctalk/auth/whatsapp'),
    );
    expect(config.contacts[0]?.roots[0]).toBe(path.join(os.homedir(), 'projects'));
  });

  it('keeps unknown channel keys for the channel to validate', () => {
    const config = parseConfig({
      ...MINIMAL,
      channels: { whatsapp: { enabled: true, browserName: 'cctalk' } },
    });
    expect((config.channels['whatsapp'] as Record<string, unknown>)['browserName']).toBe('cctalk');
  });

  it('rejects a malformed contact id with a readable message', () => {
    try {
      parseConfig({ ...MINIMAL, contacts: [{ id: '919XXXXXXXXX', name: 'X', roots: ['/tmp'] }] });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const e = err as ConfigError;
      expect(e.details.join('\n')).toMatch(/contacts\[0\]\.id/);
      expect(e.details.join('\n')).toMatch(/whatsapp:919XXXXXXXXX/);
    }
  });

  it('rejects a relative root', () => {
    const run = (): unknown =>
      parseConfig({ ...MINIMAL, contacts: [{ id: 'whatsapp:1', name: 'X', roots: ['projects'] }] });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/absolute/);
  });

  it('rejects a contact with no roots', () => {
    expect(() =>
      parseConfig({ ...MINIMAL, contacts: [{ id: 'whatsapp:1', name: 'X', roots: [] }] }),
    ).toThrow(/at least one root/);
  });

  it('rejects duplicate contact ids', () => {
    expect(() =>
      parseConfig({
        ...MINIMAL,
        contacts: [
          { id: 'whatsapp:1', name: 'A', roots: ['/tmp'] },
          { id: 'whatsapp:1', name: 'B', roots: ['/tmp'] },
        ],
      }),
    ).toThrow(/duplicate contact id/);
  });

  it('rejects a contact whose channel has no config block', () => {
    expect(() =>
      parseConfig({ ...MINIMAL, contacts: [{ id: 'telegram:1', name: 'A', roots: ['/tmp'] }] }),
    ).toThrow(/no block under "channels"/);
  });

  it('rejects inverted safety delays', () => {
    expect(() =>
      parseConfig({ ...MINIMAL, safety: { minReplyDelayMs: 9000, maxReplyDelayMs: 1000 } }),
    ).toThrow(/must be <=/);
  });

  it('rejects an out-of-range quiet hour', () => {
    expect(() =>
      parseConfig({ ...MINIMAL, defaults: { quietHours: { enabled: true, startHour: 25 } } }),
    ).toThrow(ConfigError);
  });

  it('reports several problems at once', () => {
    try {
      parseConfig({
        channels: { whatsapp: { enabled: 'yes' } },
        agent: { timeoutMs: 10 },
        contacts: [],
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).details.length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('loadConfig', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cctalk-config-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads a JSONC file from an explicit path', async () => {
    const file = path.join(dir, 'cctalk.config.jsonc');
    await fs.writeFile(
      file,
      `{
  // the only channel for now
  "channels": { "whatsapp": { "enabled": true } },
  "contacts": [
    { "id": "whatsapp:919XXXXXXXXX", "name": "Nikhil", "role": "owner", "roots": ["/tmp"] },
  ],
}`,
      'utf8',
    );
    const { config, sourcePath } = await loadConfig({ path: file });
    expect(sourcePath).toBe(file);
    expect(config.contacts).toHaveLength(1);
    expect(enabledChannels(config)).toEqual(['whatsapp']);
  });

  it('fails loudly when the file is missing', async () => {
    await expect(loadConfig({ path: path.join(dir, 'nope.jsonc') })).rejects.toThrow(ConfigError);
  });

  it('reports the line of a JSON syntax error', async () => {
    const file = path.join(dir, 'broken.jsonc');
    await fs.writeFile(file, '{\n  "channels": {\n  "whatsapp": \n}\n', 'utf8');
    await expect(loadConfig({ path: file })).rejects.toThrow(/not valid JSONC/);
  });

  it('rejects a channel that is not registered', async () => {
    const file = path.join(dir, 'cctalk.config.jsonc');
    await fs.writeFile(file, JSON.stringify(MINIMAL), 'utf8');
    await expect(loadConfig({ path: file, knownChannels: [] })).rejects.toThrow(
      /no channel named "whatsapp" is registered/,
    );
  });

  it('rejects a runner that is not registered', async () => {
    const file = path.join(dir, 'cctalk.config.jsonc');
    await fs.writeFile(file, JSON.stringify(MINIMAL), 'utf8');
    await expect(
      loadConfig({ path: file, knownChannels: ['whatsapp'], knownRunners: ['sdk'] }),
    ).rejects.toThrow(/no agent runner|no runner named/);
  });
});

describe('resolveContact', () => {
  it('returns undefined for unknown senders (default deny)', () => {
    const config = parseConfig(MINIMAL);
    expect(resolveContact(config, 'whatsapp:000')).toBeUndefined();
  });

  it('returns undefined for a disabled contact', () => {
    const config = parseConfig({
      ...MINIMAL,
      contacts: [{ id: 'whatsapp:1', name: 'X', roots: ['/tmp'], enabled: false }],
    });
    expect(resolveContact(config, 'whatsapp:1')).toBeUndefined();
  });

  it('merges defaults with per-contact overrides', () => {
    const config = parseConfig({
      ...MINIMAL,
      defaults: { policy: 'readonly', rateLimit: { perMinute: 4, perDay: 100 } },
      contacts: [
        {
          id: 'whatsapp:1',
          name: 'X',
          roots: ['/tmp/a', '/tmp/b'],
          rateLimit: { perMinute: 1, perDay: 5 },
        },
      ],
    });
    const contact = resolveContact(config, 'whatsapp:1');
    expect(contact?.policy).toBe('readonly');
    expect(contact?.rateLimit).toEqual({ perMinute: 1, perDay: 5 });
    expect(contact?.cwd).toBe('/tmp/a');
    expect(contact?.roots).toEqual(['/tmp/a', '/tmp/b']);
    expect(contact?.role).toBe('trusted');
  });
});

describe('inQuietHours', () => {
  const withHours = (startHour: number, endHour: number) =>
    parseConfig({ ...MINIMAL, defaults: { quietHours: { enabled: true, startHour, endHour } } });

  const at = (hour: number): Date => {
    const d = new Date();
    d.setHours(hour, 0, 0, 0);
    return d;
  };

  it('is always false when disabled', () => {
    expect(inQuietHours(parseConfig(MINIMAL), at(3))).toBe(false);
  });

  it('handles a same-day window', () => {
    const config = withHours(1, 7);
    expect(inQuietHours(config, at(3))).toBe(true);
    expect(inQuietHours(config, at(9))).toBe(false);
    expect(inQuietHours(config, at(7))).toBe(false);
  });

  it('handles a window that wraps past midnight', () => {
    const config = withHours(23, 7);
    expect(inQuietHours(config, at(23))).toBe(true);
    expect(inQuietHours(config, at(2))).toBe(true);
    expect(inQuietHours(config, at(12))).toBe(false);
  });
});
