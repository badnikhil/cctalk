import type { ChannelCapabilities } from '../channels/Channel.js';
import { scanSegments } from './segments.js';

/**
 * Markdown -> chat-platform formatting.
 *
 * Claude replies in GitHub-flavoured markdown. Each platform speaks its own
 * dialect, so the renderer is chosen by `ChannelCapabilities.markdown` rather
 * than by channel name — a new channel picks an existing flavour for free, and a
 * genuinely new dialect is one entry in the `renderers` map below.
 *
 * Rule that must not be broken: code (fenced or inline) is never rewritten.
 * Emphasis conversion runs only on text segments.
 */

export type MarkdownFlavor = ChannelCapabilities['markdown'];

/** Private sentinels: emphasis is parsed once, then emitted per flavour. */
const B_OPEN = '\u0001';
const B_CLOSE = '\u0002';
const I_OPEN = '\u0003';
const I_CLOSE = '\u0004';
const S_OPEN = '\u0005';
const S_CLOSE = '\u0006';
const SENTINELS = /[\u0001-\u0006]/g;

interface EmphasisChars {
  bold: [string, string];
  italic: [string, string];
  strike: [string, string];
}

/** Turn markdown emphasis into sentinels so later passes cannot confuse `**` with `*`. */
function markEmphasis(text: string): string {
  return text
    .replace(SENTINELS, '')
    .replace(/\*\*(?!\s)([^\n]+?)\*\*/g, `${B_OPEN}$1${B_CLOSE}`)
    .replace(/__(?!\s)([^\n]+?)__/g, `${B_OPEN}$1${B_CLOSE}`)
    .replace(/~~(?!\s)([^\n]+?)~~/g, `${S_OPEN}$1${S_CLOSE}`)
    .replace(/(?<![\w*\\])\*(?!\s)([^*\n]+?)\*(?![\w*])/g, `${I_OPEN}$1${I_CLOSE}`)
    .replace(/(?<![\w_\\])_(?!\s)([^_\n]+?)_(?![\w_])/g, `${I_OPEN}$1${I_CLOSE}`);
}

function applyEmphasis(text: string, chars: EmphasisChars): string {
  return text
    .replaceAll(B_OPEN, chars.bold[0])
    .replaceAll(B_CLOSE, chars.bold[1])
    .replaceAll(I_OPEN, chars.italic[0])
    .replaceAll(I_CLOSE, chars.italic[1])
    .replaceAll(S_OPEN, chars.strike[0])
    .replaceAll(S_CLOSE, chars.strike[1]);
}

/** Structural rewrites that are the same for every "plain text" flavour. */
function normalizeStructure(text: string, opts: { bullet: string; rule: string }): string {
  return text
    .replace(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, `${B_OPEN}$1${B_CLOSE}`)
    .replace(/^([ \t]*)[-*+][ \t]+/gm, `$1${opts.bullet} `)
    .replace(/^ {0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, opts.rule);
}

function stripLinks(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string, url: string) =>
      alt ? `${alt} (${url})` : url,
    )
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
      label === url ? url : `${label} (${url})`,
    );
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Telegram MarkdownV2 reserves these outside of entities. */
const MDV2_SPECIAL = /[_*[\]()~`>#+\-=|{}.!\\]/g;

function escapeMarkdownV2(text: string): string {
  return text.replace(MDV2_SPECIAL, (ch) => `\\${ch}`);
}

type Renderer = (input: string) => string;

/**
 * WhatsApp: `*bold*`, `_italic_`, `~strike~`, ```` ``` ```` blocks.
 * The info string is dropped from fences because WhatsApp renders it literally.
 * Single-backtick spans are left as-is: WhatsApp has no inline code, and showing
 * the backticks is less surprising than silently promoting them to a block.
 */
const renderWhatsApp: Renderer = (input) => {
  let out = '';
  for (const seg of scanSegments(input)) {
    if (seg.kind === 'fence') {
      out += `\`\`\`\n${seg.content}\n\`\`\``;
      if (seg.text.endsWith('\n')) out += '\n';
      continue;
    }
    if (seg.kind === 'inline-code') {
      out += seg.text;
      continue;
    }
    let text = markEmphasis(seg.text);
    text = normalizeStructure(text, { bullet: '•', rule: '──────────' });
    text = stripLinks(text);
    out += applyEmphasis(text, { bold: ['*', '*'], italic: ['_', '_'], strike: ['~', '~'] });
  }
  return out;
};

/** Telegram MarkdownV2. Everything outside an entity has to be escaped. */
const renderMarkdownV2: Renderer = (input) => {
  let out = '';
  for (const seg of scanSegments(input)) {
    if (seg.kind === 'fence') {
      const body = seg.content.replace(/([`\\])/g, '\\$1');
      out += `\`\`\`${seg.info}\n${body}\n\`\`\``;
      if (seg.text.endsWith('\n')) out += '\n';
      continue;
    }
    if (seg.kind === 'inline-code') {
      out += `\`${seg.content.replace(/([`\\])/g, '\\$1')}\``;
      continue;
    }
    let text = markEmphasis(seg.text);
    text = normalizeStructure(text, { bullet: '•', rule: '──────────' });
    text = stripLinks(text);
    text = escapeMarkdownV2(text);
    out += applyEmphasis(text, { bold: ['*', '*'], italic: ['_', '_'], strike: ['~', '~'] });
  }
  return out;
};

/** HTML (Telegram HTML mode and anything else that takes a safe subset). */
const renderHtml: Renderer = (input) => {
  let out = '';
  for (const seg of scanSegments(input)) {
    if (seg.kind === 'fence') {
      out += `<pre><code>${escapeHtml(seg.content)}</code></pre>`;
      if (seg.text.endsWith('\n')) out += '\n';
      continue;
    }
    if (seg.kind === 'inline-code') {
      out += `<code>${escapeHtml(seg.content)}</code>`;
      continue;
    }
    let text = markEmphasis(seg.text);
    text = normalizeStructure(text, { bullet: '•', rule: '──────────' });
    text = text.replace(
      /\[([^\]]+)\]\(([^)\s]+)\)/g,
      (_m, label: string, url: string) => `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`,
    );
    // Escape everything that is not already one of our sentinels or an <a> tag.
    text = text
      .split(/(<a href="[^"]*">.*?<\/a>)/g)
      .map((part) => (part.startsWith('<a href=') ? part : escapeHtml(part)))
      .join('');
    out += applyEmphasis(text, { bold: ['<b>', '</b>'], italic: ['<i>', '</i>'], strike: ['<s>', '</s>'] });
  }
  return out;
};

/** Plain text: strip markup entirely. */
const renderNone: Renderer = (input) => {
  let out = '';
  for (const seg of scanSegments(input)) {
    if (seg.kind === 'fence') {
      out += seg.content;
      if (seg.text.endsWith('\n')) out += '\n';
      continue;
    }
    if (seg.kind === 'inline-code') {
      out += seg.content;
      continue;
    }
    let text = markEmphasis(seg.text);
    text = normalizeStructure(text, { bullet: '-', rule: '──────────' });
    text = stripLinks(text);
    out += applyEmphasis(text, { bold: ['', ''], italic: ['', ''], strike: ['', ''] });
  }
  return out;
};

/** Add a flavour here and every channel that declares it gets the mapping. */
const renderers: Record<MarkdownFlavor, Renderer> = {
  whatsapp: renderWhatsApp,
  markdownv2: renderMarkdownV2,
  html: renderHtml,
  none: renderNone,
};

/** Render Claude's markdown into the dialect the target channel expects. */
export function renderMarkdown(input: string, flavor: MarkdownFlavor): string {
  if (input === '') return '';
  const renderer = renderers[flavor];
  if (!renderer) throw new Error(`unknown markdown flavor: ${String(flavor)}`);
  return renderer(input);
}

/** Convenience: render straight from a channel's capabilities. */
export function renderForChannel(input: string, capabilities: ChannelCapabilities): string {
  return renderMarkdown(input, capabilities.markdown);
}
