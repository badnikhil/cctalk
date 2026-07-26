import { describe, expect, it } from 'vitest';

import { NUDGE_TEXT } from './middleware/agent.js';
import {
  FakeChannel,
  FakeRunner,
  FRIEND_ID,
  makeConfig,
  makeHarness,
  OWNER_ID,
  STRANGER_ID,
} from './__tests__/fakes.js';

describe('dedupe', () => {
  it('answers a message once, and never again', async () => {
    const h = makeHarness();
    const message = h.channel.message('what changed yesterday?');

    const first = await h.router.accept(h.channel, message);
    const second = await h.router.accept(h.channel, message);

    expect(first.status).toBe('reply');
    expect(second).toMatchObject({ status: 'drop', stage: 'dedupe' });
    expect(h.channel.sent).toHaveLength(1);
    expect(h.runner.requests).toHaveLength(1);
    expect(h.store.kinds()).toContain('duplicate');
  });

  it('costs a duplicate nothing: no rate-limit unit is consumed', async () => {
    const h = makeHarness();
    const message = h.channel.message('hello');
    await h.router.accept(h.channel, message);
    const afterFirst = await h.store.checkRateLimit(OWNER_ID, h.config.defaults.rateLimit);
    await h.router.accept(h.channel, message);
    const afterDuplicate = await h.store.checkRateLimit(OWNER_ID, h.config.defaults.rateLimit);
    expect(afterDuplicate.remainingMinute).toBe(afterFirst.remainingMinute);
  });
});

describe('allowlist (ADR-002: default deny, silently)', () => {
  it('sends absolutely nothing to an unknown sender', async () => {
    const h = makeHarness();

    const outcome = await h.send('hello?', { senderId: STRANGER_ID });

    expect(outcome).toMatchObject({ status: 'drop', stage: 'allowlist' });
    expect(h.channel.sent).toEqual([]);
    expect(h.runner.requests).toEqual([]);
    expect(h.store.kinds()).toContain('denied');
  });

  it('does not even send a read receipt to a stranger', async () => {
    const h = makeHarness();
    await h.send('hello?', { senderId: STRANGER_ID });
    expect(h.channel.reads).toEqual([]);
  });

  it('marks an allowlisted contact read', async () => {
    const h = makeHarness();
    await h.send('hi');
    expect(h.channel.reads).toHaveLength(1);
  });

  it('ignores a contact that is present but disabled', async () => {
    const config = makeConfig({
      contacts: [
        { id: OWNER_ID, name: 'Owner', role: 'owner', roots: [process.cwd()], enabled: false },
      ],
    });
    const h = makeHarness({ config });
    const outcome = await h.send('hi');
    expect(outcome).toMatchObject({ status: 'drop', stage: 'allowlist' });
    expect(h.channel.sent).toEqual([]);
  });
});

describe('rate limiting', () => {
  it('notifies once, then goes silent', async () => {
    const config = makeConfig({
      defaults: { rateLimit: { perMinute: 2, perDay: 50 } },
    });
    const h = makeHarness({ config });

    await h.send('one');
    await h.send('two');
    const third = await h.send('three');
    const fourth = await h.send('four');
    const fifth = await h.send('five');

    expect(third).toMatchObject({ status: 'reply', stage: 'ratelimit' });
    expect(fourth).toMatchObject({ status: 'drop', stage: 'ratelimit' });
    expect(fifth).toMatchObject({ status: 'drop', stage: 'ratelimit' });

    // two answers + exactly one "slow down" notice
    expect(h.channel.sent).toHaveLength(3);
    expect(h.channel.texts()[2]).toMatch(/Slow down/i);
    expect(h.runner.requests).toHaveLength(2);
  });

  it('enforces the global daily cap across contacts', async () => {
    const config = makeConfig({
      safety: {
        minReplyDelayMs: 0,
        maxReplyDelayMs: 0,
        minChunkDelayMs: 0,
        maxChunkDelayMs: 0,
        globalDailyCap: 1,
      },
    });
    const h = makeHarness({ config });

    await h.send('first', { senderId: OWNER_ID });
    const second = await h.send('second', { senderId: FRIEND_ID });

    expect(second).toMatchObject({ status: 'reply', stage: 'ratelimit' });
    expect(h.channel.texts()[1]).toMatch(/daily message cap/i);
    expect(h.runner.requests).toHaveLength(1);
  });

  it('does not consume the contact budget when the global cap refuses', async () => {
    const config = makeConfig({
      safety: {
        minReplyDelayMs: 0,
        maxReplyDelayMs: 0,
        minChunkDelayMs: 0,
        maxChunkDelayMs: 0,
        globalDailyCap: 1,
      },
    });
    const h = makeHarness({ config });
    await h.send('first', { senderId: OWNER_ID });
    const before = await h.store.checkRateLimit(FRIEND_ID, h.config.defaults.rateLimit);
    await h.send('second', { senderId: FRIEND_ID });
    const after = await h.store.checkRateLimit(FRIEND_ID, h.config.defaults.rateLimit);
    expect(after.remainingDay).toBe(before.remainingDay);
  });
});

describe('quiet hours', () => {
  const quietConfig = makeConfig({
    defaults: { quietHours: { enabled: true, startHour: 0, endHour: 23 } },
  });

  it('queues instead of replying', async () => {
    const h = makeHarness({ config: quietConfig });

    const outcome = await h.send('are you awake?');

    expect(outcome).toMatchObject({ status: 'drop', stage: 'quietHours' });
    expect(h.channel.sent).toEqual([]);
    expect(h.deferred.size()).toBe(1);
    expect(h.store.kinds()).toContain('deferred');
  });

  it('answers the queued message when released', async () => {
    const h = makeHarness({ config: quietConfig });
    await h.send('are you awake?');

    // The daemon's ticker calls this once the window closes. Simulate the
    // window being over by disabling it, then release.
    h.config.defaults.quietHours.enabled = false;
    const released = await h.router.releaseDeferred();

    expect(released).toBe(1);
    expect(h.channel.sent).toHaveLength(1);
    expect(h.runner.requests).toHaveLength(1);
  });

  it('does not dedupe a released message away', async () => {
    const h = makeHarness({ config: quietConfig });
    await h.send('question');
    h.config.defaults.quietHours.enabled = false;
    await h.router.releaseDeferred();
    expect(h.channel.sent).toHaveLength(1);
  });
});

describe('commands', () => {
  it('dispatches /help without touching the agent, and generates it from the registry', async () => {
    const h = makeHarness();

    const outcome = await h.send('/help');

    expect(outcome).toMatchObject({ status: 'reply', stage: 'commands' });
    expect(h.runner.requests).toEqual([]);
    const help = h.channel.texts().join('\n');
    for (const command of h.commands.list()) {
      expect(help).toContain(`/${command.name}`);
    }
  });

  it('hides owner-only commands from non-owners and refuses to run them', async () => {
    const h = makeHarness();

    await h.send('/help', { senderId: FRIEND_ID });
    expect(h.channel.texts()[0]).not.toContain('/reindex');

    const outcome = await h.send('/reindex', { senderId: FRIEND_ID });
    expect(outcome).toMatchObject({ status: 'reply' });
    expect(h.channel.texts().at(-1)).toMatch(/owner-only/i);
    expect(h.index.refreshes).toBe(0);
  });

  it('/new clears the session so the next turn starts fresh', async () => {
    const h = makeHarness();
    await h.send('first question');
    expect(await h.store.getSession('fake:chat-1')).toBeDefined();

    await h.send('/new');
    expect(await h.store.getSession('fake:chat-1')).toBeUndefined();

    await h.send('second question');
    expect(h.runner.requests[1]?.sessionId).toBeUndefined();
  });

  it('passes a question that merely starts with a slash through to the agent', async () => {
    const h = makeHarness();
    const outcome = await h.send('/home/nikhil/Desktop/cctalk/src/index.ts what does this do?');
    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.runner.requests).toHaveLength(1);
  });

  it('answers an unknown command word with a hint', async () => {
    const h = makeHarness();
    await h.send('/frobnicate');
    expect(h.channel.texts()[0]).toMatch(/don't know \/frobnicate/i);
    expect(h.runner.requests).toEqual([]);
  });

  it('/whoami and /status work for an allowlisted contact', async () => {
    const h = makeHarness();
    await h.send('/whoami');
    expect(h.channel.texts().join('\n')).toContain(OWNER_ID);
    h.channel.sent.length = 0;
    await h.send('/status');
    expect(h.channel.texts().join('\n')).toMatch(/up /);
  });
});

describe('sessions', () => {
  it('persists the id on the first turn and resumes it on the second', async () => {
    const h = makeHarness();

    await h.send('first');
    const stored = await h.store.getSession('fake:chat-1');
    expect(stored?.sessionId).toBe('session-1');
    expect(stored?.turns).toBe(1);
    expect(h.runner.requests[0]?.sessionId).toBeUndefined();

    await h.send('second');
    expect(h.runner.requests[1]?.sessionId).toBe('session-1');
    expect((await h.store.getSession('fake:chat-1'))?.turns).toBe(2);
  });

  it('keys sessions by channel *and* conversation', async () => {
    const h = makeHarness();
    await h.send('a', { conversationId: 'chat-1' });
    await h.send('b', { conversationId: 'chat-2' });
    expect(await h.store.getSession('fake:chat-1')).toBeDefined();
    expect(await h.store.getSession('fake:chat-2')).toBeDefined();
  });

  it('persists the session even when the run then fails', async () => {
    const runner = new FakeRunner({
      events: () => [
        { type: 'session', sessionId: 'session-x' },
        { type: 'error', message: 'process died', retryable: true },
      ],
    });
    const h = makeHarness({ runner });

    await h.send('boom');

    expect((await h.store.getSession('fake:chat-1'))?.sessionId).toBe('session-x');
    expect(h.channel.texts()[0]).toMatch(/couldn't finish/i);
    expect(h.store.kinds()).toContain('agent_error');
  });

  it('starts a new session when the contact roots change under it', async () => {
    const h = makeHarness();
    await h.send('first');
    // Simulate an edited config: the working directory moved.
    h.config.contacts[0]!.roots = ['/tmp'];

    await h.send('second');

    expect(h.runner.requests[1]?.sessionId).toBeUndefined();
    expect(h.store.kinds()).toContain('session_reset');
  });
});

describe('serialisation and concurrency', () => {
  it('runs one message at a time per conversation', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner });

    const first = h.fire('one');
    await runner.started(1);
    const second = h.fire('two');

    // The second message must not have reached the runner yet.
    expect(runner.requests).toHaveLength(1);
    runner.release();
    await first;
    await runner.started(2);
    expect(runner.requests).toHaveLength(2);
    runner.release();
    await second;

    expect(runner.maxConcurrent).toBe(1);
    // The second turn resumed the session the first one created — which is only
    // possible because they did not overlap.
    expect(runner.requests[1]?.sessionId).toBe('session-1');
  });

  it('drops a message when the conversation queue is full instead of growing without bound', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner, maxQueueDepth: 2 });

    const first = h.fire('one');
    await runner.started(1);
    const second = h.fire('two');
    const third = await h.fire('three');

    expect(third).toMatchObject({ status: 'drop', stage: 'router' });
    runner.release();
    await first;
    await runner.started(2);
    runner.release();
    await second;
  });

  it('runs different conversations in parallel, bounded by maxConcurrent', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner });

    const a = h.fire('one', { conversationId: 'chat-a' });
    const b = h.fire('two', { conversationId: 'chat-b' });
    await runner.started(2);

    expect(runner.concurrent).toBe(2);
    runner.releaseAll();
    await Promise.all([a, b]);
    expect(runner.maxConcurrent).toBeLessThanOrEqual(h.config.agent.maxConcurrent);
  });
});

describe('/stop', () => {
  it('aborts the in-flight run without waiting in its queue', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner });

    const question = h.fire('long question');
    await runner.started();

    const stop = await h.send('/stop');

    expect(stop).toMatchObject({ status: 'reply' });
    expect(h.channel.texts()[0]).toMatch(/stopped/i);
    const outcome = await question;
    expect(outcome).toMatchObject({ status: 'handled', stage: 'agent' });
    // The cancelled run apologises for nothing: only /stop's own reply went out.
    expect(h.channel.sent).toHaveLength(1);
  });

  it('says so when nothing is running', async () => {
    const h = makeHarness();
    await h.send('/stop');
    expect(h.channel.texts()[0]).toMatch(/nothing running/i);
  });
});

describe('safety pacing', () => {
  it('waits a randomised delay before replying and between chunks', async () => {
    const config = makeConfig({
      safety: {
        minReplyDelayMs: 2000,
        maxReplyDelayMs: 6000,
        minChunkDelayMs: 1500,
        maxChunkDelayMs: 4000,
        globalDailyCap: 100,
      },
    });
    const runner = new FakeRunner({
      events: () => [
        { type: 'session', sessionId: 's' },
        { type: 'done', text: `${'a'.repeat(300)}\n\n${'b'.repeat(300)}`, sessionId: 's' },
      ],
    });
    const h = makeHarness({ config, runner, channel: new FakeChannel({ capabilities: { maxMessageLength: 320 } }) });

    await h.send('give me a long answer');

    expect(h.channel.sent).toHaveLength(2);
    // random() is fixed at 0.5 -> the midpoint of each configured range.
    expect(h.sleeps).toEqual([4000, 2750]);
  });

  it('holds a typing indicator while the agent works and clears it after', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner });

    const question = h.fire('slow one');
    await runner.started();
    expect(h.channel.typingCalls).toEqual([true]);

    runner.release();
    await question;
    expect(h.channel.typingCalls).toEqual([true, false]);
  });

  it('refreshes the typing indicator, because presence expires', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner });

    const question = h.fire('slow one');
    await runner.started();
    h.scheduler.advance(7000);
    h.scheduler.advance(7000);

    expect(h.channel.typingCalls.filter((on) => on)).toHaveLength(3);
    runner.release();
    await question;
  });

  it('sends a "still digging" nudge for a slow run, unpaced and only once', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner, nudgeAfterMs: 25_000 });

    const question = h.fire('slow one');
    await runner.started();
    h.scheduler.advance(25_000);
    h.scheduler.advance(25_000);
    await Promise.resolve();

    runner.release();
    await question;

    const nudges = h.channel.texts().filter((t) => t === NUDGE_TEXT);
    expect(nudges).toHaveLength(1);
    // The nudge itself must not have paid the pre-reply delay.
    expect(h.sleeps).toEqual([h.config.safety.minReplyDelayMs]);
  });

  it('aborts a run that outlives agent.timeoutMs and says so', async () => {
    const runner = new FakeRunner({ gate: true });
    // Nudge disabled so the only timer that fires is the wall-clock backstop.
    const h = makeHarness({ runner, nudgeAfterMs: 0 });

    const question = h.fire('endless');
    await runner.started();
    h.scheduler.advance(h.config.agent.timeoutMs);
    const outcome = await question;

    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.channel.texts()[0]).toMatch(/longer than my \d+s limit/);
  });
});

describe('the agent stage', () => {
  it('passes the contact roots, cwd, policy and the index digest', async () => {
    const h = makeHarness();
    h.index.digest = 'Projects this person may ask about: cctalk';

    await h.send('where is the router?');

    const request = h.runner.requests[0];
    expect(request?.cwd).toBe(process.cwd());
    expect(request?.roots).toEqual([process.cwd()]);
    expect(request?.policy).toBe('readonly');
    // Assert on meaning, not wording: the prompt must tell the model it is
    // read-only, must not let it claim it changed anything, must name the roots
    // it may read, and must carry the index digest (ADR-025 moved this builder
    // to src/agent/prompt.ts, which words all four differently).
    const append = request?.systemPromptAppend ?? '';
    expect(append).toMatch(/read-only/i);
    expect(append).toMatch(/never say or imply that you changed/i);
    expect(append).toContain(process.cwd());
    expect(append).toContain('Projects this person may ask about: cctalk');
  });

  it('stays silent for a message with no text (a photo, a sticker)', async () => {
    const h = makeHarness();
    const outcome = await h.send('   ');
    expect(outcome).toMatchObject({ status: 'drop', stage: 'agent' });
    expect(h.channel.sent).toEqual([]);
  });

  it('does not leave an empty answer unanswered', async () => {
    const runner = new FakeRunner({
      events: () => [{ type: 'done', text: '', sessionId: 's' }],
    });
    const h = makeHarness({ runner });
    await h.send('?');
    expect(h.channel.texts()[0]).toMatch(/nothing usable/i);
  });
});

describe('shutdown', () => {
  it('refuses new messages once paused and lets in-flight work finish', async () => {
    const runner = new FakeRunner({ gate: true });
    const h = makeHarness({ runner });

    const question = h.fire('in flight');
    await runner.started();
    h.router.pause();

    const late = await h.send('too late');
    expect(late).toMatchObject({ status: 'drop', stage: 'router' });

    runner.release();
    await question;
    expect(await h.router.drain(1000)).toBe(true);
    expect(h.channel.sent).toHaveLength(1);
  });
});
