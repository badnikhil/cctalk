import { describe, expect, it } from 'vitest';

import { backoffDelayMs, classifyDisconnect, statusCodeOf } from './reconnect.js';

/** A stand-in for the Boom error Baileys attaches to `lastDisconnect.error`. */
function boom(statusCode: number): Error {
  const err = new Error(`disconnect ${statusCode}`) as Error & { output: { statusCode: number } };
  err.output = { statusCode };
  return err;
}

describe('statusCodeOf', () => {
  it('reads the Boom status code', () => {
    expect(statusCodeOf(boom(401))).toBe(401);
  });

  it('returns undefined for a plain error or nothing at all', () => {
    expect(statusCodeOf(new Error('socket hung up'))).toBeUndefined();
    expect(statusCodeOf(undefined)).toBeUndefined();
    expect(statusCodeOf(null)).toBeUndefined();
    expect(statusCodeOf({ output: {} })).toBeUndefined();
    expect(statusCodeOf({ output: { statusCode: 'nope' } })).toBeUndefined();
  });
});

describe('classifyDisconnect — the codes that must not loop', () => {
  it('401 loggedOut stops and requires a manual re-pair', () => {
    const decision = classifyDisconnect(boom(401));
    expect(decision.action).toBe('logged_out');
    expect(decision.reason).toMatch(/npm run login/);
  });

  it('403 forbidden is fatal and must NOT reconnect', () => {
    const decision = classifyDisconnect(boom(403));
    expect(decision.action).toBe('fatal');
    expect(decision.reason).toMatch(/restriction/i);
  });

  it('440 connectionReplaced stops — another instance holds the slot', () => {
    expect(classifyDisconnect(boom(440)).action).toBe('stop');
  });

  it('411 multideviceMismatch is fatal — retrying cannot fix it', () => {
    expect(classifyDisconnect(boom(411)).action).toBe('fatal');
  });
});

describe('classifyDisconnect — the codes that should reconnect', () => {
  it('515 restartRequired reconnects immediately (normal right after pairing)', () => {
    const decision = classifyDisconnect(boom(515));
    expect(decision).toMatchObject({ action: 'reconnect', immediate: true });
  });

  it.each([
    [428, 'connectionClosed'],
    [408, 'connectionLost / timedOut'],
    [500, 'badSession'],
    [503, 'unavailableService'],
  ])('%i (%s) reconnects with backoff', (code) => {
    expect(classifyDisconnect(boom(code))).toMatchObject({ action: 'reconnect', immediate: false });
  });

  it('an unknown code reconnects with backoff rather than dying', () => {
    expect(classifyDisconnect(boom(499))).toMatchObject({ action: 'reconnect', immediate: false });
  });

  it('no error at all reconnects with backoff', () => {
    expect(classifyDisconnect(undefined)).toMatchObject({ action: 'reconnect', immediate: false });
  });
});

describe('backoffDelayMs', () => {
  const opts = { baseDelayMs: 1000, maxDelayMs: 60_000 };

  it('doubles per attempt', () => {
    const random = (): number => 1; // no jitter subtracted: full delay
    expect(backoffDelayMs(1, { ...opts, random })).toBe(1000);
    expect(backoffDelayMs(2, { ...opts, random })).toBe(2000);
    expect(backoffDelayMs(3, { ...opts, random })).toBe(4000);
    expect(backoffDelayMs(5, { ...opts, random })).toBe(16_000);
  });

  it('caps at maxDelayMs however many attempts have failed', () => {
    const random = (): number => 1;
    expect(backoffDelayMs(50, { ...opts, random })).toBe(60_000);
    expect(backoffDelayMs(2000, { ...opts, random })).toBe(60_000);
  });

  it('applies jitter of up to half the delay', () => {
    expect(backoffDelayMs(3, { ...opts, random: () => 0 })).toBe(2000);
    expect(backoffDelayMs(3, { ...opts, random: () => 1 })).toBe(4000);
    expect(backoffDelayMs(3, { ...opts, random: () => 0.5 })).toBe(3000);
  });

  it('never returns less than half the capped delay, so reconnects cannot become a hot loop', () => {
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const delay = backoffDelayMs(attempt, opts);
      expect(delay).toBeGreaterThanOrEqual(opts.baseDelayMs / 2);
      expect(delay).toBeLessThanOrEqual(opts.maxDelayMs);
    }
  });

  it('treats attempt 0 or negative as attempt 1', () => {
    const random = (): number => 1;
    expect(backoffDelayMs(0, { ...opts, random })).toBe(1000);
    expect(backoffDelayMs(-5, { ...opts, random })).toBe(1000);
  });
});
