import { scanSegments } from './segments.js';

/**
 * Split a long reply into sendable chunks.
 *
 * Guarantees:
 *  - **never splits inside a code fence.** A code block that is itself too long
 *    is cut at line boundaries and each piece is re-wrapped in its own fence, so
 *    every chunk renders as code on its own.
 *  - an unterminated fence is treated as running to end-of-input and is closed
 *    in the output (an unbalanced ``` renders as literal junk otherwise).
 *  - split points are preferred in this order: paragraph break, line break,
 *    whitespace, hard cut.
 *  - every returned chunk is non-empty and `<= limit` characters.
 *
 * Input at or under the limit is returned as a single trimmed chunk, unmodified
 * otherwise — the common case never gets reformatted.
 */

export const DEFAULT_CHUNK_LIMIT = 3500;

/** Below this a fence wrapper cannot fit, so chunking would be meaningless. */
export const MIN_CHUNK_LIMIT = 16;

export interface ChunkOptions {
  /** Max characters per chunk. Use `ChannelCapabilities.maxMessageLength`. */
  limit?: number;
}

type Unit = { kind: 'text'; text: string } | { kind: 'code'; info: string; content: string };

function fenceOpen(info: string): string {
  return info ? `\`\`\`${info}` : '```';
}

function renderCode(info: string, content: string): string {
  return `${fenceOpen(info)}\n${content}\n\`\`\``;
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+$/, ''))
    .filter((p) => p.trim() !== '');
}

function toUnits(input: string): Unit[] {
  const units: Unit[] = [];
  let buffer = '';

  const flush = (): void => {
    for (const paragraph of splitParagraphs(buffer)) {
      units.push({ kind: 'text', text: paragraph });
    }
    buffer = '';
  };

  for (const seg of scanSegments(input)) {
    if (seg.kind === 'fence') {
      flush();
      units.push({ kind: 'code', info: seg.info, content: seg.content });
    } else {
      buffer += seg.text;
    }
  }
  flush();
  return units;
}

/** Cut a string into pieces of at most `size`, ignoring word boundaries. */
function hardSplit(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** Split prose, preferring a newline, then a space, then a hard cut. */
function splitText(text: string, limit: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < 1) cut = rest.lastIndexOf(' ', limit);
    if (cut < 1) cut = limit;
    const head = rest.slice(0, cut).replace(/\s+$/, '');
    // `rest` always starts with a non-space (see trimStart below), so `head`
    // is non-empty and the loop always makes progress.
    out.push(head);
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest !== '') out.push(rest);
  return out;
}

/**
 * Split an over-long code block into several self-contained fenced blocks.
 * Falls back to plain text splitting if the limit cannot even hold a wrapper.
 */
function splitCode(info: string, content: string, limit: number): string[] {
  let open = fenceOpen(info);
  // wrapper cost: open + "\n" + content + "\n" + "```"
  let inner = limit - (open.length + 1 + 1 + 3);
  if (inner < 1 && info !== '') {
    open = '```';
    inner = limit - (open.length + 1 + 1 + 3);
  }
  if (inner < 1) return splitText(content, limit);

  const pieces: string[] = [];
  let current = '';
  for (const rawLine of content.split('\n')) {
    const parts = rawLine.length > inner ? hardSplit(rawLine, inner) : [rawLine];
    for (const part of parts) {
      const candidate = current === '' ? part : `${current}\n${part}`;
      if (candidate.length <= inner) {
        current = candidate;
      } else {
        if (current !== '') pieces.push(current);
        current = part;
      }
    }
  }
  if (current !== '') pieces.push(current);
  if (pieces.length === 0) pieces.push('');

  return pieces.map((piece) => `${open}\n${piece}\n\`\`\``);
}

export function chunkMessage(input: string, opts: ChunkOptions = {}): string[] {
  const limit = opts.limit ?? DEFAULT_CHUNK_LIMIT;
  if (!Number.isInteger(limit) || limit < MIN_CHUNK_LIMIT) {
    throw new Error(`chunk limit must be an integer >= ${MIN_CHUNK_LIMIT}, got ${limit}`);
  }

  const trimmed = input.trim();
  if (trimmed === '') return [];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let current = '';

  const flush = (): void => {
    if (current !== '') {
      chunks.push(current);
      current = '';
    }
  };

  for (const unit of toUnits(trimmed)) {
    const rendered = unit.kind === 'code' ? renderCode(unit.info, unit.content) : unit.text;
    if (rendered.trim() === '') continue;

    if (rendered.length > limit) {
      flush();
      const pieces =
        unit.kind === 'code'
          ? splitCode(unit.info, unit.content, limit)
          : splitText(unit.text, limit);
      for (const piece of pieces) {
        if (piece.trim() !== '') chunks.push(piece);
      }
      continue;
    }

    const candidate = current === '' ? rendered : `${current}\n\n${rendered}`;
    if (candidate.length <= limit) {
      current = candidate;
    } else {
      flush();
      current = rendered;
    }
  }
  flush();

  return chunks;
}
