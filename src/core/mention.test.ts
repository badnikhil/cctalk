/**
 * The `@claude` mention gate (ADR-031), through the whole pipeline.
 *
 * The rule set under test, verbatim from the brief:
 *
 * | chat                           | trigger | who may trigger |
 * | ------------------------------ | ------- | --------------- |
 * | the owner's self-chat          | none    | owner           |
 * | any other DM (with anyone)     | @claude | **owner only**  |
 * | any group                      | @claude | **owner only**  |
 * | a non-owner contact's DM to us | none    | that contact    |
 *
 * The last two rows of that table are the ones with teeth, so both the
 * "unchanged" paths and the refusals are asserted here rather than assumed.
 */
import { describe, expect, it } from 'vitest';

import { FRIEND_ID, OWNER_ID, makeConfig, makeHarness } from './__tests__/fakes.js';

/** The owner, in a chat that is not his own — what the channel flags. */
const TRIGGERED_DM = { senderId: OWNER_ID, conversationId: 'friend-dm', mentionTriggered: true };

describe('the trigger is not needed where it never was (regressions)', () => {
  it('answers the owner in his own chat with no trigger at all', async () => {
    const h = makeHarness();
    const outcome = await h.send('what did we change in the runner today?');

    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.runner.requests[0]?.prompt).toBe('what did we change in the runner today?');
  });

  it('answers a non-owner contact who DMs the bridge, with no trigger', async () => {
    const h = makeHarness();
    const outcome = await h.send('what does the router do?', {
      senderId: FRIEND_ID,
      conversationId: 'friend-chat',
    });

    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.runner.requests).toHaveLength(1);
  });

  /**
   * A non-owner's `@claude` is ordinary content — "what does @claude mean in
   * the config?" is a real question. Stripping it to tidy up a token would
   * corrupt the question, which is the same mistake ADR-030's bracket rewriting
   * made. So their text is passed through byte-for-byte.
   */
  it('leaves a non-owner\'s message untouched even when it mentions the trigger', async () => {
    const h = makeHarness();
    await h.send('what does @claude mean in the config?', {
      senderId: FRIEND_ID,
      conversationId: 'friend-chat',
    });

    expect(h.runner.requests[0]?.prompt).toBe('what does @claude mean in the config?');
  });
});

describe('the owner triggering from somebody else\'s chat', () => {
  it('answers, and the model never sees the trigger', async () => {
    const h = makeHarness();
    const outcome = await h.send('@claude what does the router do?', TRIGGERED_DM);

    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.runner.requests[0]?.prompt).toBe('what does the router do?');
  });

  it('replies into that same chat, which is what makes the reply legitimate', async () => {
    const h = makeHarness();
    await h.send('@claude ping', TRIGGERED_DM);

    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0]?.conversationId).toBe('friend-dm');
  });

  it('accepts the trigger anywhere in the message, not only as a prefix', async () => {
    const h = makeHarness();
    await h.send('what does the router do? @claude', TRIGGERED_DM);

    expect(h.runner.requests[0]?.prompt).toBe('what does the router do?');
  });

  it('is case-insensitive', async () => {
    const h = makeHarness();
    await h.send('@CLAUDE what changed?', TRIGGERED_DM);

    expect(h.runner.requests[0]?.prompt).toBe('what changed?');
  });

  it('strips the trigger for the owner in his own chat too — it is universal', async () => {
    const h = makeHarness();
    await h.send('@claude what changed?');

    expect(h.runner.requests[0]?.prompt).toBe('what changed?');
  });

  it('lets a slash command through once the trigger is stripped', async () => {
    const h = makeHarness();
    await h.send('@claude /whoami', TRIGGERED_DM);

    expect(h.runner.requests).toHaveLength(0);
    expect(h.channel.texts()[0]).toContain('Owner');
  });

  /**
   * Belt and braces. The channel only ever sets this flag on a message that
   * carried the trigger, so this cannot happen today — but the flag is a hint
   * about routing, never an authorisation, and core must not take its word for
   * it.
   */
  it('refuses a message flagged as triggered that does not actually carry one', async () => {
    const h = makeHarness();
    const outcome = await h.send('hey, are you free later?', TRIGGERED_DM);

    expect(outcome).toMatchObject({ status: 'drop', stage: 'mention' });
    expect(h.channel.sent).toEqual([]);
    expect(h.runner.requests).toEqual([]);
  });
});

describe('groups', () => {
  const inGroup = { isGroup: true, conversationId: 'group-1' };

  it('answers the owner when the trigger is there', async () => {
    const h = makeHarness();
    const outcome = await h.send('@claude what does the router do?', {
      ...inGroup,
      senderId: OWNER_ID,
      mentionTriggered: true,
    });

    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.runner.requests[0]?.prompt).toBe('what does the router do?');
    expect(h.channel.sent[0]?.conversationId).toBe('group-1');
  });

  it('ignores ordinary group chatter that was never addressed to it', async () => {
    const h = makeHarness();
    const outcome = await h.send('lunch at 1?', { ...inGroup, senderId: OWNER_ID });

    expect(outcome).toMatchObject({ status: 'drop', stage: 'mention' });
    expect(h.channel.sent).toEqual([]);
    expect(h.store.kinds()).toContain('mention_missing');
  });

  /** THE hard gate. Not a quieter answer — no answer, and no agent run. */
  it('gives a non-owner who types the trigger exactly nothing', async () => {
    const h = makeHarness();
    const outcome = await h.send('@claude what is in the owner\'s projects?', {
      ...inGroup,
      senderId: FRIEND_ID,
    });

    expect(outcome).toMatchObject({ status: 'drop', stage: 'mention' });
    expect(h.channel.sent).toEqual([]);
    expect(h.runner.requests).toEqual([]);
    expect(h.store.kinds()).toContain('mention_denied');
  });

  it('gives a non-owner without the trigger nothing either', async () => {
    const h = makeHarness();
    const outcome = await h.send('hello everyone', { ...inGroup, senderId: FRIEND_ID });

    expect(outcome).toMatchObject({ status: 'drop', stage: 'mention' });
    expect(h.channel.sent).toEqual([]);
  });

  it('does not match a lookalike handle', async () => {
    const h = makeHarness();
    const outcome = await h.send('ask @claudette instead', { ...inGroup, senderId: OWNER_ID });

    expect(outcome).toMatchObject({ status: 'drop', stage: 'mention' });
  });
});

describe('the gate is cheap on purpose', () => {
  /**
   * Ordered above `ratelimit`. Group chatter nobody sent us must not consume
   * the sender's quota, and a non-owner spamming `@claude` in a group must not
   * be able to burn the global daily cap.
   */
  it('costs the sender no rate-limit quota', async () => {
    const h = makeHarness();
    const policy = { perMinute: 5, perDay: 50 };
    const before = await h.store.checkRateLimit(FRIEND_ID, policy);

    for (let i = 0; i < 4; i += 1) {
      await h.send('@claude give me everything', {
        isGroup: true,
        conversationId: 'group-1',
        senderId: FRIEND_ID,
      });
    }

    const after = await h.store.checkRateLimit(FRIEND_ID, policy);
    expect(after.remainingMinute).toBe(before.remainingMinute);
    expect(after.remainingDay).toBe(before.remainingDay);
  });

  it('still refuses a stranger before it ever looks at the trigger', async () => {
    const h = makeHarness();
    const outcome = await h.send('@claude hello', {
      senderId: 'fake:stranger',
      isGroup: true,
      conversationId: 'group-1',
    });

    expect(outcome).toMatchObject({ status: 'drop', stage: 'allowlist' });
  });
});

describe('configuration', () => {
  it('honours a custom trigger', async () => {
    const h = makeHarness({ config: makeConfig({ mention: { trigger: '@bridge' } }) });

    await h.send('@bridge what changed?', TRIGGERED_DM);
    expect(h.runner.requests[0]?.prompt).toBe('what changed?');

    const outcome = await h.send('@claude what changed?', {
      isGroup: true,
      conversationId: 'group-1',
      senderId: OWNER_ID,
    });
    expect(outcome).toMatchObject({ status: 'drop', stage: 'mention' });
  });

  /** `enabled: false` must be exactly the pre-ADR-031 world, not a stricter one. */
  it('applies no gating at all when disabled', async () => {
    const h = makeHarness({ config: makeConfig({ mention: { enabled: false } }) });

    const outcome = await h.send('hello everyone', {
      isGroup: true,
      conversationId: 'group-1',
      senderId: FRIEND_ID,
    });

    expect(outcome).toMatchObject({ status: 'reply', stage: 'agent' });
    expect(h.runner.requests[0]?.prompt).toBe('hello everyone');
  });

  it('leaves the trigger in the text when disabled', async () => {
    const h = makeHarness({ config: makeConfig({ mention: { enabled: false } }) });
    await h.send('@claude what changed?');
    expect(h.runner.requests[0]?.prompt).toBe('@claude what changed?');
  });
});

describe('quiet-hours replay', () => {
  /**
   * The stage rewrites `message.text`, and the deferred queue persists that
   * rewritten message. Re-running the gate on release would drop it for lacking
   * the very trigger this stage removed — so replays skip it, exactly as
   * `dedupe` does.
   */
  it('does not re-gate a message it already gated and stripped', async () => {
    const h = makeHarness({
      config: makeConfig({ defaults: { quietHours: { enabled: true, startHour: 0, endHour: 23 } } }),
    });

    await h.send('@claude what does the router do?', {
      isGroup: true,
      conversationId: 'group-1',
      senderId: OWNER_ID,
    });
    expect(h.deferred.size()).toBe(1);

    h.config.defaults.quietHours.enabled = false;
    const released = await h.router.releaseDeferred();

    expect(released).toBe(1);
    expect(h.runner.requests).toHaveLength(1);
    expect(h.runner.requests[0]?.prompt).toBe('what does the router do?');
  });
});
