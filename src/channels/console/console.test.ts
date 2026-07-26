import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { MemoryStore, silentLogger } from '../../core/__tests__/fakes.js';
import type { InboundMessage } from '../../types/message.js';
import { consoleChannel } from './index.js';
import { ConsoleChannelConfigSchema } from './config.js';
import { ConsoleChannel } from './ConsoleChannel.js';

function build(overrides: Record<string, unknown> = {}): {
  channel: ConsoleChannel;
  output: PassThrough;
  lines: () => string[];
} {
  const config = ConsoleChannelConfigSchema.parse({ enabled: true, color: false, ...overrides });
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
  const channel = new ConsoleChannel(config, {
    logger: silentLogger,
    store: new MemoryStore(),
    input: new PassThrough(),
    output,
  });
  return { channel, output, lines: () => chunks.join('').split('\n').filter((l) => l !== '') };
}

describe('the console channel', () => {
  it('validates its own config block at startup, like any other channel', () => {
    expect(consoleChannel.name).toBe('console');
    expect(consoleChannel.configSchema).toBeDefined();
    const parsed = ConsoleChannelConfigSchema.parse({ enabled: true });
    expect(parsed.senderId).toBe('console:local');
    expect(parsed.markdown).toBe('none');
    expect(() => ConsoleChannelConfigSchema.parse({ enabled: true, markdown: 'klingon' })).toThrow();
  });

  it('reports the capabilities core adapts to', () => {
    const { channel } = build({ markdown: 'whatsapp', maxMessageLength: 120 });
    expect(channel.capabilities.markdown).toBe('whatsapp');
    expect(channel.capabilities.maxMessageLength).toBe(120);
    expect(channel.capabilities.typing).toBe(true);
  });

  it('emits a normalized InboundMessage as the configured sender', () => {
    const { channel } = build({ senderId: 'whatsapp:919XXXXXXXXX', conversationId: 'c1', isGroup: true });
    const seen: InboundMessage[] = [];
    channel.onMessage((m) => seen.push(m));

    channel.submit('what changed yesterday?');

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      channel: 'console',
      senderId: 'whatsapp:919XXXXXXXXX',
      conversationId: 'c1',
      text: 'what changed yesterday?',
      isGroup: true,
    });
  });

  it('gives every line a distinct message id so repeats are not deduped away', () => {
    const { channel } = build();
    const a = channel.submit('same question');
    const b = channel.submit('same question');
    expect(a.messageId).not.toBe(b.messageId);
  });

  it('writes outbound messages to stdout', async () => {
    const { channel, lines } = build();
    await channel.send({ conversationId: 'console', text: 'here is your answer' });
    expect(lines().join('\n')).toContain('here is your answer');
  });

  it('shows a typing indicator only on transitions', async () => {
    const { channel, lines } = build();
    await channel.setTyping('console', true);
    await channel.setTyping('console', true);
    await channel.setTyping('console', false);
    expect(lines().filter((l) => l.includes('typing'))).toHaveLength(1);
  });

  it('is impersonation-friendly: an unknown sender id is perfectly legal here', () => {
    const { channel } = build({ senderId: 'nobody:12345' });
    expect(channel.senderId).toBe('nobody:12345');
    // The allowlist, not the channel, is what refuses to answer it.
  });

  it('stops idempotently', async () => {
    const { channel } = build();
    await channel.stop();
    await expect(channel.stop()).resolves.toBeUndefined();
  });
});
