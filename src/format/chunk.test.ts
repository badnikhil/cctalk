import { describe, expect, it } from 'vitest';

import { chunkMessage, DEFAULT_CHUNK_LIMIT, MIN_CHUNK_LIMIT } from './chunk.js';

const LIMIT = 100;

function countFenceLines(text: string): number {
  return text.split('\n').filter((line) => /^```/.test(line)).length;
}

describe('chunkMessage', () => {
  it('returns no chunks for an empty string', () => {
    expect(chunkMessage('')).toEqual([]);
  });

  it('returns no chunks for whitespace only', () => {
    expect(chunkMessage('   \n\n\t  ')).toEqual([]);
  });

  it('returns a single trimmed chunk for short input', () => {
    expect(chunkMessage('  hello there  ')).toEqual(['hello there']);
  });

  it('keeps text of exactly the limit in one chunk', () => {
    const text = 'a'.repeat(LIMIT);
    const chunks = chunkMessage(text, { limit: LIMIT });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe(text);
  });

  it('splits text one character over the limit', () => {
    const text = 'a'.repeat(LIMIT + 1);
    const chunks = chunkMessage(text, { limit: LIMIT });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(LIMIT);
    expect(chunks.join('')).toBe(text);
  });

  it('hard-splits text with no whitespace at all', () => {
    const text = 'x'.repeat(LIMIT * 3 + 7);
    const chunks = chunkMessage(text, { limit: LIMIT });
    expect(chunks).toHaveLength(4);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(LIMIT);
    expect(chunks.join('')).toBe(text);
  });

  it('prefers paragraph boundaries', () => {
    const para = 'p'.repeat(60);
    const chunks = chunkMessage([para, para, para].join('\n\n'), { limit: LIMIT });
    expect(chunks).toEqual([para, para, para]);
  });

  it('prefers whitespace over a hard cut', () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const chunks = chunkMessage(words, { limit: LIMIT });
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(LIMIT);
      expect(chunk.startsWith('word')).toBe(true);
      expect(/word\d+$/.test(chunk)).toBe(true);
    }
    expect(chunks.join(' ')).toBe(words);
  });

  it('never splits inside a code fence that fits', () => {
    const code = ['```ts', 'const a = 1;', 'const b = 2;', '```'].join('\n');
    const prose = 'q'.repeat(90);
    const chunks = chunkMessage(`${prose}\n\n${code}\n\n${prose}`, { limit: LIMIT });
    const withCode = chunks.filter((c) => c.includes('const a = 1;'));
    expect(withCode).toHaveLength(1);
    expect(withCode[0]).toContain('const b = 2;');
    expect(countFenceLines(withCode[0] as string) % 2).toBe(0);
  });

  it('splits a single code block longer than the limit into balanced fenced chunks', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const input = ['```js', ...lines, '```'].join('\n');
    const chunks = chunkMessage(input, { limit: LIMIT });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(LIMIT);
      expect(chunk.startsWith('```')).toBe(true);
      expect(chunk.endsWith('```')).toBe(true);
      expect(countFenceLines(chunk)).toBe(2);
    }

    const recovered = chunks
      .flatMap((chunk) => chunk.split('\n').slice(1, -1))
      .join('\n');
    expect(recovered).toBe(lines.join('\n'));
  });

  it('hard-splits a code line that is longer than the limit on its own', () => {
    const longLine = 'z'.repeat(LIMIT * 2);
    const chunks = chunkMessage(['```', longLine, '```'].join('\n'), { limit: LIMIT });
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(LIMIT);
      expect(countFenceLines(chunk)).toBe(2);
    }
    const recovered = chunks.flatMap((c) => c.split('\n').slice(1, -1)).join('');
    expect(recovered).toBe(longLine);
  });

  it('closes an unclosed fence instead of emitting an unbalanced chunk', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `row ${i}`);
    const input = ['here is some code:', '', '```py', ...lines].join('\n');
    const chunks = chunkMessage(input, { limit: LIMIT });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(LIMIT);
      expect(countFenceLines(chunk) % 2).toBe(0);
    }
    expect(chunks.some((c) => c.includes('row 29'))).toBe(true);
  });

  it('keeps every chunk within the limit for a mixed document', () => {
    const input = [
      '# Heading',
      '',
      'p'.repeat(250),
      '',
      '```sh',
      ...Array.from({ length: 20 }, (_, i) => `echo "step ${i}"`),
      '```',
      '',
      'tail paragraph',
    ].join('\n');
    const chunks = chunkMessage(input, { limit: LIMIT });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(LIMIT);
      expect(chunk.trim()).not.toBe('');
    }
  });

  it('defaults to a 3500 character limit', () => {
    expect(DEFAULT_CHUNK_LIMIT).toBe(3500);
    expect(chunkMessage('a'.repeat(3500))).toHaveLength(1);
    expect(chunkMessage('a'.repeat(3501)).length).toBeGreaterThan(1);
  });

  it('rejects a nonsensical limit', () => {
    expect(() => chunkMessage('hello world', { limit: MIN_CHUNK_LIMIT - 1 })).toThrow(/limit/);
    expect(() => chunkMessage('hello world', { limit: 10.5 })).toThrow(/limit/);
  });
});
