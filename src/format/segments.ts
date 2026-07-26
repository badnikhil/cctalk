/**
 * A tiny markdown scanner shared by the renderer and the chunker.
 *
 * It only recognises the two things both of them must never get wrong: fenced
 * code blocks and inline code spans. Everything else stays raw text. Both
 * consumers need the *same* notion of "inside code", which is why this lives in
 * one file instead of being reimplemented twice.
 *
 * Invariant: `scanSegments(s).map(x => x.text).join('') === s`.
 */

export interface TextSegment {
  kind: 'text';
  text: string;
}

export interface FenceSegment {
  kind: 'fence';
  /** The exact original slice, including the fence lines. */
  text: string;
  /** Info string of the opening fence, e.g. 'ts' in ```ts. Empty when absent. */
  info: string;
  /** The code itself, without fence lines and without the trailing newline. */
  content: string;
  /** False when the block ran to end-of-input without a closing fence. */
  closed: boolean;
}

export interface InlineCodeSegment {
  kind: 'inline-code';
  /** The exact original slice, including backticks. */
  text: string;
  /** The code between the backticks. */
  content: string;
}

export type Segment = TextSegment | FenceSegment | InlineCodeSegment;

const OPEN_FENCE = /^([ ]{0,3})(`{3,}|~{3,})([^\n]*)$/;
const INLINE_CODE = /(`{1,2})([^`\n]+?)\1/g;

function isClosingFence(line: string, marker: string): boolean {
  const match = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const found = match[1] as string;
  return found[0] === marker[0] && found.length >= marker.length;
}

/** Split raw text into text / inline-code segments. */
function scanInline(text: string): Segment[] {
  if (text === '') return [];
  const segments: Segment[] = [];
  let last = 0;
  INLINE_CODE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_CODE.exec(text)) !== null) {
    if (match.index > last) {
      segments.push({ kind: 'text', text: text.slice(last, match.index) });
    }
    segments.push({ kind: 'inline-code', text: match[0], content: match[2] as string });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ kind: 'text', text: text.slice(last) });
  return segments;
}

export function scanSegments(input: string): Segment[] {
  const segments: Segment[] = [];
  let pending = '';
  let pos = 0;

  const flushPending = (): void => {
    if (pending === '') return;
    segments.push(...scanInline(pending));
    pending = '';
  };

  while (pos <= input.length) {
    const nl = input.indexOf('\n', pos);
    const lineEnd = nl === -1 ? input.length : nl;
    const line = input.slice(pos, lineEnd);
    const open = OPEN_FENCE.exec(line);

    if (!open) {
      if (nl === -1) {
        pending += line;
        break;
      }
      pending += `${line}\n`;
      pos = nl + 1;
      continue;
    }

    flushPending();

    const marker = open[2] as string;
    const info = (open[3] ?? '').trim();
    const blockStart = pos;
    let cursor = nl === -1 ? input.length : nl + 1;
    const contentStart = cursor;
    let contentEnd = input.length;
    let blockEnd = input.length;
    let closed = false;

    while (cursor < input.length) {
      const innerNl = input.indexOf('\n', cursor);
      const innerEnd = innerNl === -1 ? input.length : innerNl;
      const innerLine = input.slice(cursor, innerEnd);
      if (isClosingFence(innerLine, marker)) {
        contentEnd = cursor;
        blockEnd = innerNl === -1 ? input.length : innerNl + 1;
        closed = true;
        break;
      }
      if (innerNl === -1) break;
      cursor = innerNl + 1;
    }

    let content = input.slice(contentStart, contentEnd);
    if (content.endsWith('\n')) content = content.slice(0, -1);

    segments.push({
      kind: 'fence',
      text: input.slice(blockStart, blockEnd),
      info,
      content,
      closed,
    });

    pos = blockEnd;
    if (blockEnd >= input.length) break;
  }

  flushPending();
  return segments;
}
