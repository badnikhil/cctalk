import { describe, expect, it } from 'vitest';

import { getPolicy } from '../agent/policy.js';
import { preflight } from '../core/preflight.js';
import { GLOBAL_SESSION_KEY, sessionKeyFor } from '../core/session.js';
import { parseConfig } from './load.js';
import {
  configuredPolicyNames,
  globalSessionPolicy,
  ownerPolicyNames,
  ownerRoots,
  resolveContact,
  resolvePolicyName,
  sharesGlobalSession,
  unionRoots,
} from './resolve.js';
import type { Config, ConfigInput } from './schema.js';

/**
 * Policy resolution — ADR-035.
 *
 * The owner asked for full permissions for himself and read-only for his guest,
 * on one daemon. That makes "which policy does this contact run under?" a
 * security decision, so it has one function and these tests.
 *
 * The single most important assertion in this file is
 * `'defaults to readonly for every role when policyByRole is absent'`. A config
 * that has not opted in must never gain a shell because the code was upgraded.
 */

const ROOT = process.cwd();
const OWNER = 'fake:owner';
const GUEST = 'fake:guest';
const LIMITED = 'fake:limited';

function config(overrides: Partial<ConfigInput> = {}): Config {
  return parseConfig({
    channels: { fake: { enabled: true } },
    agent: { runner: 'fake', binary: 'true' },
    contacts: [
      { id: OWNER, name: 'Owner', role: 'owner', roots: [ROOT] },
      { id: GUEST, name: 'Guest', role: 'trusted', roots: [ROOT] },
      { id: LIMITED, name: 'Limited', role: 'limited', roots: [ROOT] },
    ],
    ...overrides,
  });
}

describe('policy resolution order', () => {
  /**
   * THE safe-default test. If `policyByRole` is absent, every role — the owner
   * included — gets `defaults.policy`, which is `readonly` unless the config
   * says otherwise. Anyone who makes `full` a hardcoded default for owners
   * fails here, and should.
   */
  it('defaults to readonly for every role when policyByRole is absent', () => {
    const c = config();
    expect(c.defaults.policy).toBe('readonly');
    expect(c.defaults.policyByRole).toBeUndefined();
    for (const id of [OWNER, GUEST, LIMITED]) {
      expect(resolveContact(c, id)?.policy, id).toBe('readonly');
    }
  });

  it('applies policyByRole when the config opts in', () => {
    const c = config({
      defaults: { policyByRole: { owner: 'full', trusted: 'readonly', limited: 'readonly' } },
    });
    expect(resolveContact(c, OWNER)?.policy).toBe('full');
    expect(resolveContact(c, GUEST)?.policy).toBe('readonly');
    expect(resolveContact(c, LIMITED)?.policy).toBe('readonly');
  });

  it('leaves roles the block does not mention on defaults.policy', () => {
    const c = config({ defaults: { policyByRole: { owner: 'full' } } });
    expect(resolveContact(c, OWNER)?.policy).toBe('full');
    expect(resolveContact(c, GUEST)?.policy).toBe('readonly');
    expect(resolveContact(c, LIMITED)?.policy).toBe('readonly');
  });

  it('lets an explicit contacts[].policy beat policyByRole', () => {
    // Authoritative means authoritative in both directions: it can narrow an
    // owner and it can widen one specific guest, and both are visible in the
    // one place a human reviews.
    const c = config({
      defaults: { policyByRole: { owner: 'full', trusted: 'readonly' } },
      contacts: [
        { id: OWNER, name: 'Owner', role: 'owner', roots: [ROOT], policy: 'readonly' },
        { id: GUEST, name: 'Guest', role: 'trusted', roots: [ROOT], policy: 'full' },
      ],
    });
    expect(resolveContact(c, OWNER)?.policy).toBe('readonly');
    expect(resolveContact(c, GUEST)?.policy).toBe('full');
  });

  it('falls back to defaults.policy, not to a literal, when that is changed', () => {
    const c = config({ defaults: { policy: 'full' } });
    expect(resolveContact(c, GUEST)?.policy).toBe('full');
  });

  it('resolvePolicyName agrees with resolveContact for every contact', () => {
    const c = config({ defaults: { policyByRole: { owner: 'full' } } });
    for (const contact of c.contacts) {
      expect(resolvePolicyName(c, contact)).toBe(resolveContact(c, contact.id)?.policy);
    }
  });
});

describe('policy names are checked at startup, not mid-question', () => {
  it('collects every name the config can produce', () => {
    const c = config({
      defaults: { policy: 'readonly', policyByRole: { owner: 'full' } },
      contacts: [
        { id: OWNER, name: 'Owner', role: 'owner', roots: [ROOT] },
        { id: GUEST, name: 'Guest', role: 'trusted', roots: [ROOT], policy: 'readonly' },
      ],
    });
    expect(configuredPolicyNames(c)).toEqual(['full', 'readonly']);
    for (const name of configuredPolicyNames(c)) expect(() => getPolicy(name)).not.toThrow();
  });

  it('refuses to start on a typo in policyByRole', async () => {
    const c = config({ defaults: { policyByRole: { owner: 'ful' } } });
    const report = await preflight(c, { skipBinaryCheck: true, quietChannels: ['fake'] });
    expect(report.problems.join('\n')).toMatch(/unknown permission policy "ful"/);
    // …and names the ones that exist, so the fix is in the same message.
    expect(report.problems.join('\n')).toMatch(/full, readonly/);
  });

  it('refuses to start on a typo in a contact policy', async () => {
    const c = config({
      contacts: [{ id: OWNER, name: 'Owner', role: 'owner', roots: [ROOT], policy: 'write' }],
    });
    const report = await preflight(c, { skipBinaryCheck: true, quietChannels: ['fake'] });
    expect(report.problems.join('\n')).toMatch(/unknown permission policy "write"/);
  });

  it('is silent on a config that only uses known presets', async () => {
    const c = config({ defaults: { policyByRole: { owner: 'full' } } });
    const report = await preflight(c, { skipBinaryCheck: true, quietChannels: ['fake'] });
    expect(report.problems).toEqual([]);
  });
});

/**
 * ADR-036 — the shared session belongs to owners. These are the resolution-level
 * assertions; the pipeline-level ones live in `core/globalSession.test.ts`.
 */
describe('who shares the global session', () => {
  it('is owners, and only in global scope', () => {
    expect(sharesGlobalSession('global', 'owner')).toBe(true);
    expect(sharesGlobalSession('global', 'trusted')).toBe(false);
    expect(sharesGlobalSession('global', 'limited')).toBe(false);
    expect(sharesGlobalSession('global', undefined)).toBe(false);
    expect(sharesGlobalSession('per-chat', 'owner')).toBe(false);
  });

  it('is the same rule the session key uses — one definition, not two', () => {
    // If these ever disagree, a contact is resolved with one set of roots and
    // served by a session that has another.
    for (const role of ['owner', 'trusted', 'limited'] as const) {
      const shared = sharesGlobalSession('global', role);
      expect(sessionKeyFor('global', 'fake', 'chat-1', role) === GLOBAL_SESSION_KEY).toBe(shared);
    }
  });

  it('separates the owners union from the indexer union', () => {
    const c = parseConfig({
      channels: { fake: { enabled: true } },
      agent: { runner: 'fake', binary: 'true' },
      session: { scope: 'global' },
      contacts: [
        { id: OWNER, name: 'Owner', role: 'owner', roots: [ROOT] },
        { id: GUEST, name: 'Guest', role: 'trusted', roots: [`${ROOT}/src`] },
      ],
    });
    expect(ownerRoots(c)).toEqual([ROOT]);
    // The indexer still covers both — one index, filtered per contact (ADR-024).
    expect(unionRoots(c)).toEqual([ROOT, `${ROOT}/src`].sort());
  });

  it('reports the shared session’s policy as the first enabled owner’s', () => {
    const c = config({
      session: { scope: 'global' },
      defaults: { policyByRole: { owner: 'full' } },
    });
    expect(globalSessionPolicy(c)).toBe('full');
    expect(ownerPolicyNames(c)).toEqual(['full']);
  });

  it('notices two owners who resolve to different policies', () => {
    const c = parseConfig({
      channels: { fake: { enabled: true } },
      agent: { runner: 'fake', binary: 'true' },
      session: { scope: 'global' },
      contacts: [
        { id: OWNER, name: 'Owner', role: 'owner', roots: [ROOT], policy: 'full' },
        { id: 'fake:owner2', name: 'Owner Two', role: 'owner', roots: [ROOT], policy: 'readonly' },
      ],
    });
    expect(ownerPolicyNames(c)).toEqual(['full', 'readonly']);
  });
});
