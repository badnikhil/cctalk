import { describe, expect, it } from 'vitest';

import { makeConfig, silentLogger } from '../core/__tests__/fakes.js';
import type { Config, ContactConfig } from './schema.js';
import {
  ASSUMED_COUNTRY_CODE,
  RuntimeAllowlist,
  defaultContactName,
  normalizeContactId,
  rootsForNewContact,
} from './allowlist.js';
import { resolveContact } from './resolve.js';

/**
 * `/allow`, `/deny`, `/who` (ADR-033).
 *
 * The failure this whole module is written against is silent: an id that does
 * not match the `senderId` a channel produces is simply never resolved, so the
 * contact is ignored exactly like a stranger and nothing anywhere says why.
 * Normalisation therefore gets more tests than anything else here.
 */

function withOverlay(config: Config, stored: ContactConfig[] = []): {
  allowlist: RuntimeAllowlist;
  writes: ContactConfig[][];
} {
  const writes: ContactConfig[][] = [];
  const allowlist = new RuntimeAllowlist({
    config,
    logger: silentLogger,
    file: '/tmp/cctalk-test-allowlist.json',
    read: async () => stored,
    persist: async (contacts) => {
      writes.push(contacts.map((c) => ({ ...c })));
    },
  });
  return { allowlist, writes };
}

describe('normalizeContactId', () => {
  it('takes an explicit <channel>:<id> at face value', () => {
    expect(normalizeContactId('whatsapp:919111111111', 'whatsapp')).toEqual({
      id: 'whatsapp:919111111111',
      assumedCountryCode: false,
    });
  });

  it('lowercases the channel prefix of an explicit id', () => {
    expect(normalizeContactId('WhatsApp:919111111111', 'whatsapp')?.id).toBe(
      'whatsapp:919111111111',
    );
  });

  it('accepts digits with a country code', () => {
    expect(normalizeContactId('919111111111', 'whatsapp')).toEqual({
      id: 'whatsapp:919111111111',
      assumedCountryCode: false,
    });
  });

  it('strips +, spaces, dashes, dots and brackets', () => {
    for (const written of ['+91 91111 11111', '+91-91111-11111', '(91) 9111111111', '+91.9111111111']) {
      expect(normalizeContactId(written, 'whatsapp')?.id).toBe('whatsapp:919111111111');
    }
  });

  it('assumes the local country code for a bare 10-digit number, and says so', () => {
    expect(normalizeContactId('9111111111', 'whatsapp')).toEqual({
      id: `whatsapp:${ASSUMED_COUNTRY_CODE}9111111111`,
      assumedCountryCode: true,
    });
  });

  it('drops a national trunk 0 and an international 00 prefix', () => {
    expect(normalizeContactId('09111111111', 'whatsapp')?.id).toBe('whatsapp:919111111111');
    expect(normalizeContactId('0091 9111111111', 'whatsapp')?.id).toBe('whatsapp:919111111111');
  });

  it('uses the channel the command arrived on', () => {
    expect(normalizeContactId('9111111111', 'telegram')?.id).toBe(
      `telegram:${ASSUMED_COUNTRY_CODE}9111111111`,
    );
  });

  it('refuses anything that is not a number written like a number', () => {
    for (const bad of ['', '   ', 'nikhil', 'nikhil@example.com', '12345', '1234567890123456789']) {
      expect(normalizeContactId(bad, 'whatsapp')).toBeUndefined();
    }
  });

  it('refuses an explicit id that is not a legal contact id', () => {
    expect(normalizeContactId('9whatsapp:123', 'whatsapp')).toBeUndefined();
    expect(normalizeContactId('whatsapp:', 'whatsapp')).toBeUndefined();
  });
});

describe('defaultContactName', () => {
  it('ends in the last four digits, so /who is at least a hint', () => {
    expect(defaultContactName('whatsapp:919111114321')).toBe('Guest 4321');
  });
});

describe('rootsForNewContact', () => {
  it('copies the owner\'s roots', () => {
    const config = makeConfig({
      contacts: [
        { id: 'fake:owner', name: 'Owner', role: 'owner', roots: ['/tmp'] },
        { id: 'fake:friend', name: 'Friend', role: 'trusted', roots: ['/usr'] },
      ],
    });
    expect(rootsForNewContact(config)).toEqual(['/tmp']);
  });
});

describe('RuntimeAllowlist.add', () => {
  it('adds a contact that resolves immediately, with no restart', async () => {
    const config = makeConfig();
    const { allowlist } = withOverlay(config);
    expect(resolveContact(config, 'fake:919111111111')).toBeUndefined();

    const result = await allowlist.add({
      id: 'fake:919111111111',
      name: 'Guest 1111',
      role: 'trusted',
    });

    expect(result.status).toBe('added');
    const resolved = resolveContact(config, 'fake:919111111111');
    expect(resolved).toMatchObject({ name: 'Guest 1111', role: 'trusted' });
  });

  it('gives the new contact the owner\'s roots', async () => {
    const config = makeConfig();
    const { allowlist } = withOverlay(config);
    await allowlist.add({ id: 'fake:919111111111', name: 'Guest', role: 'trusted' });

    expect(resolveContact(config, 'fake:919111111111')?.roots).toEqual(
      resolveContact(config, 'fake:owner')?.roots,
    );
  });

  it('persists only the overlay entries, never the config-authored ones', async () => {
    const config = makeConfig();
    const { allowlist, writes } = withOverlay(config);
    await allowlist.add({ id: 'fake:919111111111', name: 'Guest', role: 'trusted' });

    expect(writes).toHaveLength(1);
    expect(writes[0]?.map((c) => c.id)).toEqual(['fake:919111111111']);
  });

  it('reports an id that is already there, and where it came from', async () => {
    const config = makeConfig();
    const { allowlist } = withOverlay(config);

    const result = await allowlist.add({ id: 'fake:owner', name: 'x', role: 'trusted' });
    expect(result).toMatchObject({ status: 'exists', entry: { source: 'config', name: 'Owner' } });
  });

  /**
   * The same cross-check `ConfigSchema` does. A contact on a channel with no
   * block can never receive anything, so accepting it would be a silent no-op
   * dressed up as success — the exact failure mode this module exists to avoid.
   */
  it('refuses a channel that is not configured', async () => {
    const config = makeConfig();
    const { allowlist } = withOverlay(config);

    const result = await allowlist.add({ id: 'telegram:123456', name: 'x', role: 'trusted' });
    expect(result).toMatchObject({ status: 'rejected' });
    expect(config.contacts.some((c) => c.id === 'telegram:123456')).toBe(false);
  });

  it('refuses a malformed id', async () => {
    const { allowlist } = withOverlay(makeConfig());
    expect(await allowlist.add({ id: 'nope', name: 'x', role: 'trusted' })).toMatchObject({
      status: 'rejected',
    });
  });
});

describe('RuntimeAllowlist.remove', () => {
  it('removes an overlay entry and stops resolving it', async () => {
    const config = makeConfig();
    const { allowlist, writes } = withOverlay(config);
    await allowlist.add({ id: 'fake:919111111111', name: 'Guest', role: 'trusted' });

    const result = await allowlist.remove('fake:919111111111');

    expect(result.status).toBe('removed');
    expect(resolveContact(config, 'fake:919111111111')).toBeUndefined();
    expect(writes.at(-1)).toEqual([]);
  });

  /**
   * "Config wins" is only a safe rule if it is a visible one: the refusal says
   * where the entry came from and what to do instead.
   */
  it('refuses to remove a contact that came from the config file', async () => {
    const config = makeConfig();
    const { allowlist } = withOverlay(config);

    const result = await allowlist.remove('fake:friend');

    expect(result.status).toBe('refused');
    expect(result.status === 'refused' && result.reason).toMatch(/config file/i);
    expect(resolveContact(config, 'fake:friend')).toBeDefined();
  });

  it('says so when there is nothing to remove', async () => {
    const { allowlist } = withOverlay(makeConfig());
    expect(await allowlist.remove('fake:nobody')).toMatchObject({ status: 'absent' });
  });

  /** Every administrative command is owner-only, so this would be unrecoverable. */
  it('refuses to remove the only owner', async () => {
    const config = makeConfig({
      contacts: [{ id: 'fake:owner', name: 'Owner', role: 'owner', roots: [process.cwd()] }],
    });
    const { allowlist } = withOverlay(config);
    await allowlist.add({ id: 'fake:919111111111', name: 'Second', role: 'trusted' });

    // The configured owner is refused for being config-authored...
    expect(await allowlist.remove('fake:owner')).toMatchObject({ status: 'refused' });

    // ...and an overlay-added sole owner is refused for being the sole owner.
    const soleOwnerConfig = makeConfig({ contacts: [] });
    soleOwnerConfig.contacts.push({
      id: 'fake:owner2',
      name: 'Owner2',
      role: 'owner',
      roots: [process.cwd()],
      enabled: true,
    });
    const { allowlist: second } = withOverlay(soleOwnerConfig);
    expect(await second.remove('fake:owner2')).toMatchObject({ status: 'refused' });
  });
});

describe('RuntimeAllowlist.load', () => {
  it('merges stored entries into the live config', async () => {
    const config = makeConfig();
    const stored: ContactConfig[] = [
      {
        id: 'fake:919111111111',
        name: 'Guest',
        role: 'trusted',
        roots: [process.cwd()],
        enabled: true,
      },
    ];
    const { allowlist } = withOverlay(config, stored);

    expect(await allowlist.load()).toBe(1);
    expect(resolveContact(config, 'fake:919111111111')).toMatchObject({ name: 'Guest' });
  });

  it('lets the config file win over an overlay entry with the same id', async () => {
    const config = makeConfig();
    const stored: ContactConfig[] = [
      {
        id: 'fake:friend',
        name: 'Impostor',
        role: 'owner',
        roots: [process.cwd()],
        enabled: true,
      },
    ];
    const { allowlist } = withOverlay(config, stored);

    expect(await allowlist.load()).toBe(0);
    expect(resolveContact(config, 'fake:friend')).toMatchObject({
      name: 'Friend',
      role: 'trusted',
    });
  });
});

describe('RuntimeAllowlist.list', () => {
  it('tags every entry with its source', async () => {
    const config = makeConfig();
    const { allowlist } = withOverlay(config);
    await allowlist.add({ id: 'fake:919111111111', name: 'Guest', role: 'trusted' });

    expect(allowlist.list()).toMatchObject([
      { id: 'fake:owner', source: 'config' },
      { id: 'fake:friend', source: 'config' },
      { id: 'fake:919111111111', source: 'overlay' },
    ]);
  });
});
