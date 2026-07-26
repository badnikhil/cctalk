import { describe, expect, it } from 'vitest';

import { hasMention, stripMention } from './mention.js';

const TRIGGER = '@claude';

describe('hasMention', () => {
  it('finds the trigger at the start, in the middle and at the end', () => {
    expect(hasMention('@claude what does the router do?', TRIGGER)).toBe(true);
    expect(hasMention('hey @claude what does the router do?', TRIGGER)).toBe(true);
    expect(hasMention('what does the router do? @claude', TRIGGER)).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(hasMention('@Claude hi', TRIGGER)).toBe(true);
    expect(hasMention('@CLAUDE hi', TRIGGER)).toBe(true);
  });

  it('is false when the trigger is absent', () => {
    expect(hasMention('what does the router do?', TRIGGER)).toBe(false);
    expect(hasMention('', TRIGGER)).toBe(false);
  });

  /**
   * The one that matters in a group: a partial match would hand somebody's
   * unrelated message to the agent, in front of everyone, with no way for them
   * to know why.
   */
  it('does not match inside a longer word', () => {
    expect(hasMention('ask @claudette about it', TRIGGER)).toBe(false);
    expect(hasMention('mail me at nikhil@claude.example', TRIGGER)).toBe(false);
    expect(hasMention('@claude9 is a different handle', TRIGGER)).toBe(false);
  });

  it('still matches when punctuation follows', () => {
    expect(hasMention('@claude, what changed?', TRIGGER)).toBe(true);
    expect(hasMention('(@claude) look', TRIGGER)).toBe(true);
    expect(hasMention('@claude?', TRIGGER)).toBe(true);
  });

  it('honours a different configured trigger, including regex metacharacters', () => {
    expect(hasMention('hey @bot.dev ping', '@bot.dev')).toBe(true);
    // The `.` must be a literal, not "any character".
    expect(hasMention('hey @botxdev ping', '@bot.dev')).toBe(false);
  });
});

describe('stripMention', () => {
  it('removes the trigger and the space it was standing in front of', () => {
    expect(stripMention('@claude what does the router do?', TRIGGER)).toBe(
      'what does the router do?',
    );
    expect(stripMention('hey @claude what does the router do?', TRIGGER)).toBe(
      'hey what does the router do?',
    );
    expect(stripMention('what does the router do? @claude', TRIGGER)).toBe(
      'what does the router do?',
    );
  });

  it('removes every occurrence', () => {
    expect(stripMention('@claude ping @claude', TRIGGER)).toBe('ping');
  });

  /**
   * A pasted snippet is a normal thing to send. The trigger goes; the shape of
   * the message — newlines, indentation, brackets — does not.
   */
  it('leaves the rest of the message byte-identical', () => {
    const text = '@claude why does this fail?\n\n  at foo (bar.ts:1)\n  arr[0]\n  List[int]';
    expect(stripMention(text, TRIGGER)).toBe(
      'why does this fail?\n\n  at foo (bar.ts:1)\n  arr[0]\n  List[int]',
    );
  });

  it('keeps a newline that follows the trigger, and the indentation after it', () => {
    expect(stripMention('@claude\n  const x = arr[0];', TRIGGER)).toBe('const x = arr[0];');
    expect(stripMention('look:\n  @claude explain', TRIGGER)).toBe('look:\n  explain');
  });

  it('leaves a near-miss alone', () => {
    expect(stripMention('ask @claudette about it', TRIGGER)).toBe('ask @claudette about it');
  });

  it('returns empty when the message was nothing but the trigger', () => {
    expect(stripMention('@claude', TRIGGER)).toBe('');
    expect(stripMention('  @claude  ', TRIGGER)).toBe('');
  });
});
