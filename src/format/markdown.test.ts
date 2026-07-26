import { describe, expect, it } from 'vitest';

import { renderForChannel, renderMarkdown } from './markdown.js';
import { scanSegments } from './segments.js';
import type { ChannelCapabilities } from '../channels/Channel.js';

describe('scanSegments', () => {
  it('reconstructs the input exactly', () => {
    const samples = [
      '',
      'plain text',
      'a\n\nb',
      '```\ncode\n```',
      'before\n```ts\nx()\n```\nafter\n',
      'unclosed\n```js\nstill code',
      'inline `code` here',
      '```\n```',
    ];
    for (const sample of samples) {
      expect(scanSegments(sample).map((s) => s.text).join('')).toBe(sample);
    }
  });

  it('marks an unterminated fence as not closed', () => {
    const segments = scanSegments('text\n```js\nnever ends');
    const fence = segments.find((s) => s.kind === 'fence');
    expect(fence).toBeDefined();
    expect(fence?.kind === 'fence' && fence.closed).toBe(false);
    expect(fence?.kind === 'fence' && fence.content).toBe('never ends');
    expect(fence?.kind === 'fence' && fence.info).toBe('js');
  });

  it('does not treat backticks inside a fence as inline code', () => {
    const segments = scanSegments('```\na `b` c\n```');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.kind).toBe('fence');
  });
});

describe('renderMarkdown (whatsapp)', () => {
  const render = (s: string): string => renderMarkdown(s, 'whatsapp');

  it('returns an empty string unchanged', () => {
    expect(render('')).toBe('');
  });

  it('converts bold', () => {
    expect(render('a **bold** b')).toBe('a *bold* b');
    expect(render('a __bold__ b')).toBe('a *bold* b');
  });

  it('converts italic', () => {
    expect(render('a *it* b')).toBe('a _it_ b');
    expect(render('a _it_ b')).toBe('a _it_ b');
  });

  it('converts strikethrough', () => {
    expect(render('a ~~gone~~ b')).toBe('a ~gone~ b');
  });

  it('does not confuse bold with italic', () => {
    expect(render('**b** and *i*')).toBe('*b* and _i_');
  });

  it('leaves snake_case identifiers alone', () => {
    expect(render('call some_function_name now')).toBe('call some_function_name now');
  });

  it('converts headings to bold', () => {
    expect(render('## Results\ntext')).toBe('*Results*\ntext');
  });

  it('converts bullets', () => {
    expect(render('- one\n- two')).toBe('• one\n• two');
  });

  it('flattens links', () => {
    expect(render('see [docs](https://x.dev)')).toBe('see docs (https://x.dev)');
  });

  it('strips the language tag from fences and keeps code verbatim', () => {
    const input = '```ts\nconst a = **1**;\n```';
    expect(render(input)).toBe('```\nconst a = **1**;\n```');
  });

  it('never rewrites markdown inside a code fence', () => {
    const input = 'before\n\n```\n# not a heading\n- not a bullet\n**not bold**\n```\n\nafter';
    const out = render(input);
    expect(out).toContain('# not a heading');
    expect(out).toContain('- not a bullet');
    expect(out).toContain('**not bold**');
    expect(out.startsWith('before')).toBe(true);
  });

  it('leaves inline code spans untouched', () => {
    expect(render('use `**literal**` here')).toBe('use `**literal**` here');
  });

  it('strips control-character sentinels from input', () => {
    const injected = `evil\u0001injected\u0002text`;
    expect(render(injected)).toBe('evilinjectedtext');
  });
});

describe('renderMarkdown (other flavours)', () => {
  it('strips all markup for "none"', () => {
    expect(renderMarkdown('**b** and *i* and `c`', 'none')).toBe('b and i and c');
    expect(renderMarkdown('```js\nx()\n```', 'none')).toBe('x()');
  });

  it('emits tags for "html"', () => {
    expect(renderMarkdown('**b**', 'html')).toBe('<b>b</b>');
    expect(renderMarkdown('`a<b>`', 'html')).toBe('<code>a&lt;b&gt;</code>');
    expect(renderMarkdown('```\n1 < 2\n```', 'html')).toBe('<pre><code>1 &lt; 2</code></pre>');
  });

  it('escapes reserved characters for "markdownv2"', () => {
    expect(renderMarkdown('a. b!', 'markdownv2')).toBe('a\\. b\\!');
    expect(renderMarkdown('**b**', 'markdownv2')).toBe('*b*');
    expect(renderMarkdown('```ts\nx()\n```', 'markdownv2')).toBe('```ts\nx()\n```');
  });

  it('throws on an unknown flavour', () => {
    expect(() => renderMarkdown('x', 'klingon' as never)).toThrow(/unknown markdown flavor/);
  });
});

describe('renderForChannel', () => {
  it('picks the flavour from capabilities', () => {
    const caps: ChannelCapabilities = {
      typing: true,
      readReceipts: true,
      quotedReplies: true,
      markdown: 'whatsapp',
      maxMessageLength: 4096,
    };
    expect(renderForChannel('**hi**', caps)).toBe('*hi*');
  });
});
