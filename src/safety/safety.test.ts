import { describe, expect, it } from 'vitest';

import { globalCapPolicy, GLOBAL_RATE_KEY } from './cap.js';
import { noSleep, randomBetween, realSleep } from './delay.js';
import { Nudge } from './nudge.js';
import { Pacer } from './pacer.js';
import { TypingKeeper } from './typing.js';
import { FakeChannel, FakeScheduler, makeConfig, MemoryStore } from '../core/__tests__/fakes.js';

describe('randomBetween', () => {
  it('stays inside the range', () => {
    for (let i = 0; i < 100; i += 1) {
      const value = randomBetween(2000, 6000);
      expect(value).toBeGreaterThanOrEqual(2000);
      expect(value).toBeLessThanOrEqual(6000);
    }
  });

  it('is deterministic given a deterministic source', () => {
    expect(randomBetween(1000, 5000, () => 0)).toBe(1000);
    expect(randomBetween(1000, 5000, () => 1)).toBe(5000);
    expect(randomBetween(1000, 5000, () => 0.5)).toBe(3000);
  });

  it('tolerates a reversed or degenerate range', () => {
    expect(randomBetween(5000, 1000, () => 0)).toBe(1000);
    expect(randomBetween(0, 0)).toBe(0);
  });
});

describe('Pacer', () => {
  const safety = makeConfig({
    safety: {
      minReplyDelayMs: 2000,
      maxReplyDelayMs: 6000,
      minChunkDelayMs: 1500,
      maxChunkDelayMs: 4000,
      globalDailyCap: 300,
    },
  }).safety;

  it('never replies instantly', async () => {
    const slept: number[] = [];
    const pacer = new Pacer({
      safety,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await pacer.beforeReply();
    await pacer.betweenChunks();
    expect(slept[0]).toBeGreaterThanOrEqual(2000);
    expect(slept[1]).toBeGreaterThanOrEqual(1500);
  });

  it('varies the delay between calls (a fixed delay is a fingerprint)', () => {
    const pacer = new Pacer({ safety, sleep: noSleep });
    const values = new Set(Array.from({ length: 50 }, () => pacer.nextReplyDelayMs()));
    expect(values.size).toBeGreaterThan(5);
  });

  it('returns early when the signal aborts, so shutdown is not held up', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const wait = realSleep(5000, controller.signal);
    controller.abort();
    await wait;
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('TypingKeeper', () => {
  it('keeps refreshing until stopped, because presence expires', async () => {
    const channel = new FakeChannel();
    const scheduler = new FakeScheduler();
    const keeper = new TypingKeeper({
      channel,
      conversationId: 'c',
      refreshMs: 7000,
      scheduler,
    });

    keeper.start();
    expect(channel.typingCalls).toEqual([true]);
    scheduler.advance(7000);
    scheduler.advance(7000);
    expect(channel.typingCalls.filter(Boolean)).toHaveLength(3);

    await keeper.stop();
    expect(channel.typingCalls.at(-1)).toBe(false);
    expect(scheduler.live()).toHaveLength(0);
  });

  it('does nothing at all on a channel without typing support', async () => {
    const channel = new FakeChannel({ capabilities: { typing: false } });
    const keeper = new TypingKeeper({ channel, conversationId: 'c', scheduler: new FakeScheduler() });
    expect(keeper.supported).toBe(false);
    keeper.start();
    await keeper.stop();
    expect(channel.typingCalls).toEqual([]);
  });

  it('survives a channel whose setTyping rejects', async () => {
    const channel = new FakeChannel();
    channel.setTyping = async (): Promise<void> => {
      throw new Error('presence failed');
    };
    const keeper = new TypingKeeper({ channel, conversationId: 'c', scheduler: new FakeScheduler() });
    keeper.start();
    await expect(keeper.stop()).resolves.toBeUndefined();
  });
});

describe('Nudge', () => {
  it('fires once, after the threshold', () => {
    const scheduler = new FakeScheduler();
    let fired = 0;
    const nudge = new Nudge({ afterMs: 25_000, scheduler, onFire: () => (fired += 1) });
    nudge.start();
    scheduler.advance(24_000);
    expect(fired).toBe(0);
    scheduler.advance(25_000);
    expect(fired).toBe(1);
    scheduler.advance(25_000);
    expect(fired).toBe(1);
  });

  it('does not fire once cancelled', () => {
    const scheduler = new FakeScheduler();
    let fired = 0;
    const nudge = new Nudge({ afterMs: 25_000, scheduler, onFire: () => (fired += 1) });
    nudge.start();
    nudge.cancel();
    scheduler.advance(25_000);
    expect(fired).toBe(0);
  });

  it('swallows a throwing callback', () => {
    const scheduler = new FakeScheduler();
    const nudge = new Nudge({
      afterMs: 1,
      scheduler,
      onFire: () => {
        throw new Error('send failed');
      },
    });
    nudge.start();
    expect(() => scheduler.advance(1)).not.toThrow();
    expect(nudge.fired).toBe(true);
  });
});

describe('global daily cap', () => {
  it('is a day-only budget on the reserved key', async () => {
    const safety = makeConfig({
      safety: {
        minReplyDelayMs: 0,
        maxReplyDelayMs: 0,
        minChunkDelayMs: 0,
        maxChunkDelayMs: 0,
        globalDailyCap: 2,
      },
    }).safety;
    const store = new MemoryStore();
    const policy = globalCapPolicy(safety);
    expect(policy.perMinute).toBe(Number.POSITIVE_INFINITY);

    expect((await store.consumeRateLimit(GLOBAL_RATE_KEY, policy)).allowed).toBe(true);
    expect((await store.consumeRateLimit(GLOBAL_RATE_KEY, policy)).allowed).toBe(true);
    const third = await store.consumeRateLimit(GLOBAL_RATE_KEY, policy);
    expect(third.allowed).toBe(false);
    expect(third.scope).toBe('day');
  });
});
