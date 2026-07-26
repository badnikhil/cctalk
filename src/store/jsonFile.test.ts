import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { JsonFileStore } from './jsonFile.js';

let dir: string;
let statePath: string;
let auditPath: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cctalk-store-'));
  statePath = path.join(dir, 'state.json');
  auditPath = path.join(dir, 'audit.jsonl');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function newStore(now?: () => number): Promise<JsonFileStore> {
  const store = new JsonFileStore({ statePath, auditPath, ...(now ? { now } : {}) });
  await store.init();
  return store;
}

describe('JsonFileStore sessions', () => {
  it('stores, updates and clears the conversation -> session mapping', async () => {
    const store = await newStore();
    expect(await store.getSession('c1')).toBeUndefined();

    const first = await store.saveSession('c1', 's-1', { cwd: '/tmp/proj' });
    expect(first.sessionId).toBe('s-1');
    expect(first.turns).toBe(1);
    expect(first.cwd).toBe('/tmp/proj');

    const second = await store.saveSession('c1', 's-1');
    expect(second.turns).toBe(2);
    expect(second.cwd).toBe('/tmp/proj');
    expect(second.createdAt).toBe(first.createdAt);

    expect(await store.listSessions()).toHaveLength(1);
    await store.clearSession('c1');
    expect(await store.getSession('c1')).toBeUndefined();
    await store.close();
  });

  it('survives a restart', async () => {
    const a = await newStore();
    await a.saveSession('c1', 's-1');
    await a.close();

    const b = await newStore();
    expect((await b.getSession('c1'))?.sessionId).toBe('s-1');
    await b.close();
  });
});

describe('JsonFileStore dedupe', () => {
  it('reports a message as seen only after the first call', async () => {
    const store = await newStore();
    expect(await store.seen('m1')).toBe(false);
    expect(await store.seen('m1')).toBe(true);
    expect(await store.seen('m2')).toBe(false);
    await store.close();
  });

  it('remembers seen ids across a restart', async () => {
    const a = await newStore();
    expect(await a.seen('m1')).toBe(false);
    await a.close();

    const b = await newStore();
    expect(await b.seen('m1')).toBe(true);
    await b.close();
  });

  it('expires ids past the TTL', async () => {
    let now = 1_000_000;
    const store = new JsonFileStore({
      statePath,
      auditPath,
      dedupeTtlMs: 1000,
      now: () => now,
    });
    await store.init();
    expect(await store.seen('old')).toBe(false);
    now += 5000;
    expect(await store.seen('trigger-prune')).toBe(false);
    expect(await store.seen('old')).toBe(false);
    await store.close();
  });

  it('bounds the number of retained ids', async () => {
    const store = new JsonFileStore({ statePath, auditPath, dedupeMaxEntries: 3 });
    await store.init();
    for (const id of ['a', 'b', 'c', 'd', 'e']) await store.seen(id);
    const raw = JSON.parse(await fs.readFile(statePath, 'utf8')) as { seen: Record<string, number> };
    expect(Object.keys(raw.seen)).toHaveLength(3);
    expect(Object.keys(raw.seen)).toContain('e');
    await store.close();
  });
});

describe('JsonFileStore rate limits', () => {
  it('enforces the per-minute budget and reports retryAfter', async () => {
    let now = Date.UTC(2026, 6, 26, 12, 0, 0);
    const store = new JsonFileStore({ statePath, auditPath, now: () => now });
    await store.init();
    const policy = { perMinute: 2, perDay: 100 };

    expect((await store.consumeRateLimit('u', policy)).allowed).toBe(true);
    expect((await store.consumeRateLimit('u', policy)).allowed).toBe(true);

    const denied = await store.consumeRateLimit('u', policy);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('minute');
    expect(denied.retryAfterMs).toBeGreaterThan(0);

    now += 61_000;
    expect((await store.consumeRateLimit('u', policy)).allowed).toBe(true);
    await store.close();
  });

  it('enforces the per-day budget', async () => {
    const store = await newStore();
    const policy = { perMinute: 100, perDay: 1 };
    expect((await store.consumeRateLimit('g', policy)).allowed).toBe(true);
    const denied = await store.consumeRateLimit('g', policy);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('day');
    await store.close();
  });

  it('checkRateLimit consumes nothing', async () => {
    const store = await newStore();
    const policy = { perMinute: 1, perDay: 10 };
    expect((await store.checkRateLimit('u', policy)).allowed).toBe(true);
    expect((await store.checkRateLimit('u', policy)).allowed).toBe(true);
    expect((await store.consumeRateLimit('u', policy)).allowed).toBe(true);
    expect((await store.checkRateLimit('u', policy)).allowed).toBe(false);
    await store.close();
  });
});

describe('JsonFileStore durability', () => {
  it('leaves no temp files and writes parseable JSON', async () => {
    const store = await newStore();
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => store.saveSession(`c${i}`, `s${i}`)),
    );
    await store.close();

    const entries = await fs.readdir(dir);
    expect(entries.filter((e) => e.includes('.tmp'))).toHaveLength(0);

    const parsed = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
      sessions: Record<string, unknown>;
    };
    expect(Object.keys(parsed.sessions)).toHaveLength(25);
  });

  it('recovers from a corrupt state file instead of refusing to start', async () => {
    await fs.writeFile(statePath, '{ this is not json', 'utf8');
    const store = await newStore();
    expect(await store.getSession('anything')).toBeUndefined();
    await store.saveSession('c1', 's1');
    expect((await store.getSession('c1'))?.sessionId).toBe('s1');
    const entries = await fs.readdir(dir);
    expect(entries.some((e) => e.includes('corrupt'))).toBe(true);
    await store.close();
  });

  it('refuses to be used before init()', async () => {
    const store = new JsonFileStore({ statePath, auditPath });
    await expect(store.seen('x')).rejects.toThrow(/init\(\)/);
  });
});

describe('JsonFileStore audit', () => {
  it('appends one JSON object per line, in order', async () => {
    const store = await newStore();
    await store.audit({ kind: 'inbound', senderId: 'whatsapp:919XXXXXXXXX' });
    await store.audit({ kind: 'outbound', conversationId: 'c1', detail: { chunks: 2 } });
    await store.close();

    const lines = (await fs.readFile(auditPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0] as string) as { kind: string; ts: number };
    expect(first.kind).toBe('inbound');
    expect(typeof first.ts).toBe('number');
    const second = JSON.parse(lines[1] as string) as { detail: { chunks: number } };
    expect(second.detail.chunks).toBe(2);
  });
});
