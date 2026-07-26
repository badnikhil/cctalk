import { describe, expect, it } from 'vitest';

import { displayNameOf, extractMessage, extractText, textOfContent, timestampMs } from './extract.js';

describe('extractText — the ordinary shapes', () => {
  it('reads a plain text message from `conversation`', () => {
    expect(extractText({ conversation: 'hello there' })).toBe('hello there');
  });

  it('reads a quoted / link-preview / mention message from extendedTextMessage.text', () => {
    expect(extractText({ extendedTextMessage: { text: 'what did I change yesterday?' } })).toBe(
      'what did I change yesterday?',
    );
  });

  it('reads an image caption', () => {
    expect(extractText({ imageMessage: { caption: 'look at this stack trace' } })).toBe(
      'look at this stack trace',
    );
  });

  it('reads a video caption', () => {
    expect(extractText({ videoMessage: { caption: 'repro' } })).toBe('repro');
  });

  it('reads a document caption', () => {
    expect(extractText({ documentMessage: { caption: 'the log file' } })).toBe('the log file');
  });

  it('trims surrounding whitespace', () => {
    expect(extractText({ conversation: '   spaced   ' })).toBe('spaced');
  });
});

describe('extractText — nothing to say', () => {
  it('returns empty for a caption-less image', () => {
    expect(extractText({ imageMessage: {} })).toBe('');
  });

  it('returns empty for a sticker', () => {
    expect(extractText({ stickerMessage: {} })).toBe('');
  });

  it('returns empty for an audio note', () => {
    expect(extractText({ audioMessage: {} })).toBe('');
  });

  it('returns empty for a reaction', () => {
    expect(extractText({ reactionMessage: { text: 'x' } })).toBe('');
  });

  it('returns empty for null / undefined / {}', () => {
    expect(extractText(null)).toBe('');
    expect(extractText(undefined)).toBe('');
    expect(extractText({})).toBe('');
  });

  it('returns empty when a text field is null rather than absent', () => {
    expect(extractText({ extendedTextMessage: { text: null } })).toBe('');
    expect(extractText({ imageMessage: { caption: null } })).toBe('');
  });
});

describe('extractText — wrapper types nest the content one level deeper', () => {
  it('unwraps an ephemeral (disappearing) message', () => {
    const result = extractMessage({
      ephemeralMessage: { message: { conversation: 'vanishing question' } },
    });
    expect(result.text).toBe('vanishing question');
    expect(result.type).toBe('conversation');
    expect(result.unwrapped).toBe(true);
  });

  it('unwraps a view-once message', () => {
    expect(extractText({ viewOnceMessage: { message: { imageMessage: { caption: 'peek' } } } })).toBe(
      'peek',
    );
  });

  it('unwraps viewOnceMessageV2', () => {
    expect(extractText({ viewOnceMessageV2: { message: { conversation: 'v2' } } })).toBe('v2');
  });

  it('unwraps viewOnceMessageV2Extension', () => {
    expect(extractText({ viewOnceMessageV2Extension: { message: { conversation: 'v2x' } } })).toBe(
      'v2x',
    );
  });

  it('unwraps documentWithCaptionMessage', () => {
    const result = extractMessage({
      documentWithCaptionMessage: { message: { documentMessage: { caption: 'see attached' } } },
    });
    expect(result.text).toBe('see attached');
    expect(result.type).toBe('documentMessage');
    expect(result.unwrapped).toBe(true);
  });

  it('unwraps nested wrappers (ephemeral around view-once)', () => {
    expect(
      extractText({
        ephemeralMessage: {
          message: { viewOnceMessage: { message: { conversation: 'doubly wrapped' } } },
        },
      }),
    ).toBe('doubly wrapped');
  });

  it('reports unwrapped=false for an unwrapped message', () => {
    expect(extractMessage({ conversation: 'plain' }).unwrapped).toBe(false);
  });

  it('finds nothing in a wrapper with no inner content', () => {
    expect(extractText({ ephemeralMessage: {} })).toBe('');
  });
});

describe('extractText — interactive replies', () => {
  it('reads a button reply label', () => {
    expect(extractText({ buttonsResponseMessage: { selectedDisplayText: 'Yes' } })).toBe('Yes');
  });

  it('reads a template button reply label', () => {
    expect(extractText({ templateButtonReplyMessage: { selectedDisplayText: 'Retry' } })).toBe('Retry');
  });

  it('reads a list reply title', () => {
    expect(extractText({ listResponseMessage: { title: 'Option B' } })).toBe('Option B');
  });
});

describe('extractMessage — reported content type', () => {
  it('names the content type after unwrapping, not the wrapper', () => {
    expect(
      extractMessage({ ephemeralMessage: { message: { imageMessage: { caption: 'x' } } } }).type,
    ).toBe('imageMessage');
  });

  it('names the type even when there is no text', () => {
    expect(extractMessage({ stickerMessage: {} }).type).toBe('stickerMessage');
  });
});

describe('textOfContent', () => {
  it('does not unwrap — it reads one already-unwrapped object', () => {
    expect(textOfContent({ ephemeralMessage: { message: { conversation: 'inner' } } })).toBe('');
    expect(textOfContent({ conversation: 'inner' })).toBe('inner');
  });
});

describe('timestampMs', () => {
  const now = (): number => 1_700_000_000_000;

  it('converts WhatsApp seconds to milliseconds', () => {
    expect(timestampMs(1_600_000_000, now)).toBe(1_600_000_000_000);
  });

  it('handles the protobuf Long-like object form', () => {
    expect(timestampMs({ low: 0, high: 0, toNumber: () => 1_600_000_001 }, now)).toBe(
      1_600_000_001_000,
    );
  });

  it('handles a numeric string', () => {
    expect(timestampMs('1600000002', now)).toBe(1_600_000_002_000);
  });

  it('falls back to now rather than dating a message to 1970', () => {
    expect(timestampMs(undefined, now)).toBe(now());
    expect(timestampMs(null, now)).toBe(now());
    expect(timestampMs(0, now)).toBe(now());
    expect(timestampMs({}, now)).toBe(now());
    expect(timestampMs(Number.NaN, now)).toBe(now());
  });
});

describe('displayNameOf', () => {
  it('passes through a real push name', () => {
    expect(displayNameOf('  Nikhil  ')).toBe('Nikhil');
  });

  it('treats blank and non-strings as absent', () => {
    expect(displayNameOf('   ')).toBeUndefined();
    expect(displayNameOf(undefined)).toBeUndefined();
    expect(displayNameOf(null)).toBeUndefined();
    expect(displayNameOf(42)).toBeUndefined();
  });
});
