import { describe, expect, it } from 'vitest';

import {
  classifyChat,
  conversationIdFor,
  isConversationalChat,
  isDirectChat,
  isGroupChat,
  isLidJid,
  isPhoneNumberJid,
  jidDigits,
  normalizeJid,
  phoneNumberToJid,
  pickLidJid,
  pickPhoneNumberJid,
  selfSenderId,
  senderIdCandidates,
  senderJidsOf,
  toSenderId,
} from './jid.js';

const PN = '919XXXXXXXXX@s.whatsapp.net'.replace(/X/g, '1');
const PN_DIGITS = '919111111111';
const LID = '183746152837465@lid';
const LID_DIGITS = '183746152837465';
const GROUP = '120363001122334455@g.us';

describe('classifyChat', () => {
  it('recognises a phone-number 1:1 chat', () => {
    expect(classifyChat(PN)).toBe('dm');
  });

  it('recognises a LID 1:1 chat (phone-number hiding)', () => {
    expect(classifyChat(LID)).toBe('dm');
  });

  it('recognises the legacy @c.us form as a 1:1 chat', () => {
    expect(classifyChat('919111111111@c.us')).toBe('dm');
  });

  it('recognises a group', () => {
    expect(classifyChat(GROUP)).toBe('group');
  });

  it('recognises status before broadcast (status also ends with @broadcast)', () => {
    expect(classifyChat('status@broadcast')).toBe('status');
  });

  it('recognises a broadcast list', () => {
    expect(classifyChat('123456789@broadcast')).toBe('broadcast');
  });

  it('recognises a newsletter/channel', () => {
    expect(classifyChat('120363099887766@newsletter')).toBe('newsletter');
  });

  it('recognises hosted PN and hosted LID', () => {
    expect(classifyChat('919111111111@hosted')).toBe('dm');
    expect(classifyChat('183746152837465@hosted.lid')).toBe('dm');
  });

  it('returns unknown for junk', () => {
    expect(classifyChat(undefined)).toBe('unknown');
    expect(classifyChat(null)).toBe('unknown');
    expect(classifyChat('')).toBe('unknown');
    expect(classifyChat('not-a-jid')).toBe('unknown');
    expect(classifyChat('someone@call')).toBe('unknown');
  });
});

describe('isConversationalChat', () => {
  it('allows only real conversations', () => {
    expect(isConversationalChat(PN)).toBe(true);
    expect(isConversationalChat(LID)).toBe(true);
    expect(isConversationalChat(GROUP)).toBe(true);
  });

  it('rejects status, broadcast lists and newsletters — never automate those', () => {
    expect(isConversationalChat('status@broadcast')).toBe(false);
    expect(isConversationalChat('123@broadcast')).toBe(false);
    expect(isConversationalChat('120363099887766@newsletter')).toBe(false);
    expect(isConversationalChat(undefined)).toBe(false);
  });

  it('agrees with the narrow predicates', () => {
    expect(isDirectChat(PN)).toBe(true);
    expect(isDirectChat(GROUP)).toBe(false);
    expect(isGroupChat(GROUP)).toBe(true);
    expect(isGroupChat(PN)).toBe(false);
  });
});

describe('normalizeJid', () => {
  it('strips the device suffix', () => {
    expect(normalizeJid('919111111111:12@s.whatsapp.net')).toBe(PN);
  });

  it('canonicalises @c.us to @s.whatsapp.net', () => {
    expect(normalizeJid('919111111111@c.us')).toBe(PN);
  });

  it('leaves a LID in the lid namespace', () => {
    expect(normalizeJid('183746152837465:3@lid')).toBe(LID);
  });

  it('leaves a group jid alone', () => {
    expect(normalizeJid(GROUP)).toBe(GROUP);
  });

  it('returns undefined instead of an empty string for junk', () => {
    expect(normalizeJid('nonsense')).toBeUndefined();
    expect(normalizeJid('')).toBeUndefined();
    expect(normalizeJid(undefined)).toBeUndefined();
  });
});

describe('jidDigits', () => {
  it('extracts the user part without device or server', () => {
    expect(jidDigits('919111111111:7@s.whatsapp.net')).toBe(PN_DIGITS);
    expect(jidDigits(LID)).toBe(LID_DIGITS);
    expect(jidDigits(GROUP)).toBe('120363001122334455');
  });

  it('returns undefined when there are no digits', () => {
    expect(jidDigits('@s.whatsapp.net')).toBeUndefined();
    expect(jidDigits(undefined)).toBeUndefined();
    expect(jidDigits('plain')).toBeUndefined();
  });
});

describe('phone-number vs LID discrimination', () => {
  it('classifies both namespaces', () => {
    expect(isPhoneNumberJid(PN)).toBe(true);
    expect(isPhoneNumberJid('919111111111@c.us')).toBe(true);
    expect(isPhoneNumberJid(LID)).toBe(false);
    expect(isLidJid(LID)).toBe(true);
    expect(isLidJid('183746152837465@hosted.lid')).toBe(true);
    expect(isLidJid(PN)).toBe(false);
  });

  it('picks the right member of a (primary, alt) pair in either order', () => {
    expect(pickPhoneNumberJid({ primary: LID, alt: PN })).toBe(PN);
    expect(pickPhoneNumberJid({ primary: PN, alt: LID })).toBe(PN);
    expect(pickLidJid({ primary: LID, alt: PN })).toBe(LID);
    expect(pickLidJid({ primary: PN, alt: LID })).toBe(LID);
    expect(pickPhoneNumberJid({ primary: LID })).toBeUndefined();
  });
});

describe('toSenderId', () => {
  it('normalizes a PN-addressed sender', () => {
    expect(toSenderId({ primary: PN })).toBe(`whatsapp:${PN_DIGITS}`);
  });

  it('prefers the phone number when the chat is LID-addressed but the PN is known', () => {
    expect(toSenderId({ primary: LID, alt: PN })).toBe(`whatsapp:${PN_DIGITS}`);
  });

  it('produces the same id in both addressing modes for the same human', () => {
    expect(toSenderId({ primary: PN, alt: LID })).toBe(toSenderId({ primary: LID, alt: PN }));
  });

  it('falls back to an explicitly namespaced lid id when only a LID is known', () => {
    expect(toSenderId({ primary: LID })).toBe(`whatsapp:lid:${LID_DIGITS}`);
  });

  it('ignores the device suffix', () => {
    expect(toSenderId({ primary: '919111111111:41@s.whatsapp.net' })).toBe(`whatsapp:${PN_DIGITS}`);
  });

  it('returns undefined when nothing usable is present', () => {
    expect(toSenderId({})).toBeUndefined();
    expect(toSenderId({ primary: null, alt: undefined })).toBeUndefined();
    expect(toSenderId({ primary: 'garbage' })).toBeUndefined();
  });

  it('lists every candidate id, best first', () => {
    expect(senderIdCandidates({ primary: LID, alt: PN })).toEqual([
      `whatsapp:${PN_DIGITS}`,
      `whatsapp:lid:${LID_DIGITS}`,
    ]);
    expect(senderIdCandidates({})).toEqual([]);
  });
});

describe('senderJidsOf', () => {
  it('uses remoteJid/remoteJidAlt for a 1:1 chat', () => {
    expect(senderJidsOf({ remoteJid: LID, remoteJidAlt: PN })).toEqual({ primary: LID, alt: PN });
  });

  it('uses participant/participantAlt in a group — the group jid is not a person', () => {
    expect(
      senderJidsOf({ remoteJid: GROUP, participant: LID, participantAlt: PN }),
    ).toEqual({ primary: LID, alt: PN });
  });

  it('yields a group-participant senderId identical to their 1:1 senderId', () => {
    const inGroup = toSenderId(senderJidsOf({ remoteJid: GROUP, participant: LID, participantAlt: PN }));
    const inDm = toSenderId(senderJidsOf({ remoteJid: PN }));
    expect(inGroup).toBe(inDm);
  });
});

describe('conversationIdFor', () => {
  it('is a sendable jid for a 1:1 chat', () => {
    expect(conversationIdFor({ remoteJid: PN })).toBe(PN);
  });

  it('is stable when WhatsApp flips a chat between PN and LID addressing', () => {
    const pnAddressed = conversationIdFor({ remoteJid: PN, remoteJidAlt: LID });
    const lidAddressed = conversationIdFor({ remoteJid: LID, remoteJidAlt: PN });
    expect(pnAddressed).toBe(PN);
    expect(lidAddressed).toBe(PN);
  });

  it('keeps a LID-only chat in the lid namespace', () => {
    expect(conversationIdFor({ remoteJid: LID })).toBe(LID);
  });

  it('uses the group jid for a group', () => {
    expect(conversationIdFor({ remoteJid: GROUP, remoteJidAlt: PN })).toBe(GROUP);
  });

  it('returns undefined for junk', () => {
    expect(conversationIdFor({})).toBeUndefined();
    expect(conversationIdFor({ remoteJid: '' })).toBeUndefined();
  });
});

describe('selfSenderId', () => {
  it('prefers the account phone number', () => {
    expect(selfSenderId({ id: LID, lid: LID, phoneNumber: PN })).toBe(`whatsapp:${PN_DIGITS}`);
  });

  it('works when only `id` is populated', () => {
    expect(selfSenderId({ id: '919111111111:23@s.whatsapp.net' })).toBe(`whatsapp:${PN_DIGITS}`);
  });
});

describe('phoneNumberToJid', () => {
  it('builds a PN jid from digits, tolerating formatting', () => {
    expect(phoneNumberToJid('+91 91111 11111')).toBe(PN);
  });
});
