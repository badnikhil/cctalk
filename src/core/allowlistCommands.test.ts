/**
 * `/allow`, `/deny` and `/who` end to end through the pipeline (ADR-033).
 *
 * The property that matters most is "effective immediately": the point of the
 * feature is not writing a file, it is that the next message from that number
 * is answered without a restart. So every add/remove here is followed by an
 * actual message from that number.
 */
import { describe, expect, it } from 'vitest';

import { FRIEND_ID, OWNER_ID, makeHarness } from './__tests__/fakes.js';

const NEW_NUMBER = '9111111111';
const NEW_ID = 'fake:919111111111';

describe('/allow', () => {
  it('adds a number and answers it on the very next message', async () => {
    const h = makeHarness();

    // Before: default-deny, in silence (ADR-002).
    const before = await h.send('hello?', { senderId: NEW_ID, conversationId: 'new-chat' });
    expect(before).toMatchObject({ status: 'drop', stage: 'allowlist' });

    await h.send(`/allow ${NEW_NUMBER}`);

    const after = await h.send('what does the router do?', {
      senderId: NEW_ID,
      conversationId: 'new-chat',
    });
    expect(after).toMatchObject({ status: 'reply', stage: 'agent' });
  });

  /**
   * The one silent failure mode: a wrong id is simply never resolved and the
   * contact is ignored exactly like a stranger. The reply has to make a wrong
   * assumption visible in the same breath.
   */
  it('says which id it actually added, and that it guessed a country code', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);

    const reply = h.channel.texts().at(-1) ?? '';
    expect(reply).toContain(NEW_ID);
    expect(reply).toMatch(/assumed country code/i);
  });

  it('does not claim to have guessed when the number was fully qualified', async () => {
    const h = makeHarness();
    await h.send('/allow 919111111111');

    const reply = h.channel.texts().at(-1) ?? '';
    expect(reply).toContain(NEW_ID);
    expect(reply).not.toMatch(/assumed/i);
  });

  it('defaults the role to trusted and accepts an explicit one', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);
    expect(h.config.contacts.find((c) => c.id === NEW_ID)?.role).toBe('trusted');

    await h.send('/allow 919222222222 limited');
    expect(h.config.contacts.find((c) => c.id === 'fake:919222222222')?.role).toBe('limited');
  });

  it('rejects a role that is not one', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER} admin`);

    expect(h.channel.texts().at(-1)).toMatch(/not a role/i);
    expect(h.config.contacts.some((c) => c.id === NEW_ID)).toBe(false);
  });

  it('says what it could not parse instead of adding nothing quietly', async () => {
    const h = makeHarness();
    await h.send('/allow nikhil@example.com');

    expect(h.channel.texts().at(-1)).toMatch(/can't turn/i);
    expect(h.config.contacts).toHaveLength(2);
  });

  it('warns that the new contact can read what the owner can read', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);
    expect(h.channel.texts().at(-1)).toMatch(/same directories/i);
  });

  it('is owner-only', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`, { senderId: FRIEND_ID, conversationId: 'friend-chat' });

    expect(h.channel.texts().at(-1)).toMatch(/owner-only/i);
    expect(h.config.contacts.some((c) => c.id === NEW_ID)).toBe(false);
    expect(h.store.kinds()).toContain('command_denied');
  });

  it('audits every add', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);

    const audit = h.store.audits.find((a) => a.kind === 'contact_allowed');
    expect(audit).toMatchObject({ senderId: OWNER_ID, detail: { added: NEW_ID, role: 'trusted' } });
  });

  it('persists the overlay so the contact survives a restart', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);

    expect(h.overlayWrites.at(-1)?.map((c) => c.id)).toEqual([NEW_ID]);
  });
});

describe('/deny', () => {
  it('removes an added number and silences it again', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);

    await h.send(`/deny ${NEW_NUMBER}`);

    const after = await h.send('still there?', { senderId: NEW_ID, conversationId: 'new-chat' });
    expect(after).toMatchObject({ status: 'drop', stage: 'allowlist' });
    expect(h.overlayWrites.at(-1)).toEqual([]);
  });

  /** "Config wins" has to be a visible rule, not a mystery no-op. */
  it('refuses a contact that came from the config file, and explains why', async () => {
    const h = makeHarness();
    await h.send('/deny fake:friend');

    expect(h.channel.texts().at(-1)).toMatch(/config file/i);
    expect(h.config.contacts.some((c) => c.id === FRIEND_ID)).toBe(true);
  });

  it('refuses to remove the caller', async () => {
    const h = makeHarness();
    await h.send(`/deny ${OWNER_ID}`);

    expect(h.channel.texts().at(-1)).toMatch(/that's you/i);
    expect(h.config.contacts.some((c) => c.id === OWNER_ID)).toBe(true);
  });

  it('says so when there is nothing to remove', async () => {
    const h = makeHarness();
    await h.send('/deny 919999999999');
    expect(h.channel.texts().at(-1)).toMatch(/isn't on the list/i);
  });

  it('is owner-only', async () => {
    const h = makeHarness();
    await h.send(`/deny ${NEW_NUMBER}`, { senderId: FRIEND_ID, conversationId: 'friend-chat' });
    expect(h.channel.texts().at(-1)).toMatch(/owner-only/i);
  });

  it('audits every removal', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);
    await h.send(`/deny ${NEW_NUMBER}`);

    expect(h.store.audits.find((a) => a.kind === 'contact_denied')).toMatchObject({
      detail: { removed: NEW_ID },
    });
  });
});

describe('/who', () => {
  it('lists everyone and says where each entry came from', async () => {
    const h = makeHarness();
    await h.send(`/allow ${NEW_NUMBER}`);

    await h.send('/who');
    const reply = h.channel.texts().at(-1) ?? '';

    expect(reply).toContain(OWNER_ID);
    expect(reply).toContain(FRIEND_ID);
    expect(reply).toContain(NEW_ID);
    expect(reply).toContain('config file');
    expect(reply).toContain('added with /allow');
  });

  it('says config entries win, so a reader knows /deny will refuse them', async () => {
    const h = makeHarness();
    await h.send('/who');
    expect(h.channel.texts().at(-1)).toMatch(/config.*win|cannot remove/i);
  });

  it('points at the overlay file', async () => {
    const h = makeHarness();
    await h.send('/who');
    expect(h.channel.texts().at(-1)).toContain(h.allowlist.overlayPath);
  });

  it('is owner-only — it is the guest list', async () => {
    const h = makeHarness();
    await h.send('/who', { senderId: FRIEND_ID, conversationId: 'friend-chat' });
    expect(h.channel.texts().at(-1)).toMatch(/owner-only/i);
  });
});
