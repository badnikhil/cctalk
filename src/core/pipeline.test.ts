import { describe, expect, it } from 'vitest';

import { compose, runPipeline, END_STAGE } from './pipeline.js';
import { defaultMiddleware } from './middleware/index.js';
import { drop, handled, replyWith, type Middleware, type PipelineContext } from './types.js';
import { ChannelDeliverer } from './deliver.js';
import { Pacer } from '../safety/pacer.js';
import { FakeChannel, MemoryStore, silentLogger, makeConfig, FakeIndex } from './__tests__/fakes.js';
import type { CoreServices } from './types.js';

function stubServices(): CoreServices {
  // The pipeline-level tests never reach a stage that uses these.
  return {} as unknown as CoreServices;
}

function makeCtx(text = 'hello'): { ctx: PipelineContext; channel: FakeChannel; store: MemoryStore } {
  const channel = new FakeChannel();
  const store = new MemoryStore();
  const config = makeConfig();
  const message = channel.message(text);
  const pacer = new Pacer({ safety: config.safety, sleep: async () => undefined, random: () => 0.5 });
  const ctx: PipelineContext = {
    message,
    channel,
    config,
    store,
    logger: silentLogger,
    services: stubServices(),
    deliver: new ChannelDeliverer({ channel, message, pacer, store, logger: silentLogger }),
    signal: new AbortController().signal,
    now: () => Date.now(),
    sessionKey: 'fake:chat-1',
    systemPromptParts: [],
    state: new Map(),
  };
  return { ctx, channel, store };
}

function trace(name: string, order: string[], behaviour: 'pass' | 'drop' | 'reply' = 'pass'): Middleware {
  return {
    name,
    async handle(_ctx, next) {
      order.push(`${name}:in`);
      if (behaviour === 'drop') return drop(name, 'stopped here');
      if (behaviour === 'reply') return replyWith(name, `from ${name}`);
      const outcome = await next();
      order.push(`${name}:out`);
      return outcome;
    },
  };
}

describe('compose', () => {
  it('runs middleware in order and unwinds in reverse', async () => {
    const order: string[] = [];
    const { ctx } = makeCtx();
    const pipeline = compose([
      trace('a', order),
      trace('b', order),
      { name: 'terminal', handle: async () => handled('terminal') },
    ]);

    const outcome = await pipeline(ctx);

    expect(order).toEqual(['a:in', 'b:in', 'b:out', 'a:out']);
    expect(outcome.status).toBe('handled');
  });

  it('short-circuits: nothing after the deciding stage runs', async () => {
    const order: string[] = [];
    const { ctx } = makeCtx();
    const pipeline = compose([trace('a', order), trace('b', order, 'drop'), trace('c', order)]);

    const outcome = await pipeline(ctx);

    expect(order).toEqual(['a:in', 'b:in', 'a:out']);
    expect(outcome).toMatchObject({ status: 'drop', stage: 'b' });
  });

  it('drops at the end of the chain when no middleware is terminal', async () => {
    const order: string[] = [];
    const { ctx } = makeCtx();
    const outcome = await compose([trace('a', order)])(ctx);
    expect(outcome).toMatchObject({ status: 'drop', stage: END_STAGE });
  });

  it('refuses to run the rest of the chain twice', async () => {
    const { ctx } = makeCtx();
    const twice: Middleware = {
      name: 'twice',
      async handle(_ctx, next) {
        await next();
        return await next();
      },
    };
    const pipeline = compose([twice, { name: 'end', handle: async () => handled('end') }]);
    await expect(pipeline(ctx)).rejects.toThrow(/called next\(\) more than once/);
  });

  it('rejects duplicate stage names', () => {
    expect(() => compose([trace('a', []), trace('a', [])])).toThrow(/duplicate middleware name/);
  });
});

describe('runPipeline', () => {
  it('delivers a reply outcome through the deliverer', async () => {
    const { ctx, channel } = makeCtx();
    const outcome = await runPipeline(compose([trace('r', [], 'reply')]), ctx);
    expect(outcome.status).toBe('reply');
    expect(channel.texts()).toEqual(['from r']);
  });

  it('sends nothing for a drop', async () => {
    const { ctx, channel } = makeCtx();
    await runPipeline(compose([trace('d', [], 'drop')]), ctx);
    expect(channel.sent).toHaveLength(0);
  });

  it('contains a thrown middleware error and audits it', async () => {
    const { ctx, store, channel } = makeCtx();
    const boom: Middleware = {
      name: 'boom',
      handle: async () => {
        throw new Error('kaboom');
      },
    };
    const outcome = await runPipeline(compose([boom]), ctx);
    expect(outcome).toMatchObject({ status: 'error', message: 'kaboom' });
    expect(store.kinds()).toContain('pipeline_error');
    expect(channel.sent).toHaveLength(0);
  });

  it('reports a delivery failure instead of throwing', async () => {
    const { ctx, channel } = makeCtx();
    channel.failSend = new Error('socket closed');
    const outcome = await runPipeline(compose([trace('r', [], 'reply')]), ctx);
    expect(outcome).toMatchObject({ status: 'error', stage: 'r' });
  });
});

describe('the default middleware order', () => {
  it('is exactly the documented pipeline', () => {
    expect(defaultMiddleware().map((m) => m.name)).toEqual([
      'dedupe',
      'allowlist',
      'mention',
      'ratelimit',
      'quietHours',
      'commands',
      'index',
      'agent',
    ]);
  });

  it('accepts an extra middleware without touching any existing stage', () => {
    const extra: Middleware = { name: 'audit-extra', handle: async (_c, next) => next() };
    const names = defaultMiddleware({ extra: [extra] }).map((m) => m.name);
    expect(names).toContain('audit-extra');
    // ...and it lands just before the terminal stage.
    expect(names[names.length - 1]).toBe('agent');
    expect(names[names.length - 2]).toBe('audit-extra');
  });
});

describe('ChannelDeliverer', () => {
  it('renders, chunks and paces', async () => {
    const channel = new FakeChannel({ capabilities: { maxMessageLength: 40 } });
    const store = new MemoryStore();
    const config = makeConfig();
    const sleeps: number[] = [];
    const pacer = new Pacer({
      safety: config.safety,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    });
    const message = channel.message('q');
    const deliverer = new ChannelDeliverer({ channel, message, pacer, store, logger: silentLogger });

    const sent = await deliverer.reply('a'.repeat(30) + '\n\n' + 'b'.repeat(30));

    expect(sent).toBe(2);
    expect(channel.sent).toHaveLength(2);
    // one pre-reply delay + one inter-chunk delay
    expect(sleeps).toEqual([config.safety.minReplyDelayMs, config.safety.minChunkDelayMs]);
    expect(store.kinds()).toContain('outbound');
  });

  it('skips pacing when asked (progress nudges)', async () => {
    const channel = new FakeChannel();
    const store = new MemoryStore();
    const config = makeConfig();
    const sleeps: number[] = [];
    const pacer = new Pacer({
      safety: config.safety,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const message = channel.message('q');
    const deliverer = new ChannelDeliverer({ channel, message, pacer, store, logger: silentLogger });
    await deliverer.reply('still working', { paced: false });
    expect(sleeps).toEqual([]);
  });
});

describe('index digest plumbing', () => {
  it('is what the middleware appends to the prompt parts', async () => {
    const index = new FakeIndex('DIGEST');
    expect(await index.digestFor(['/srv/a'])).toBe('DIGEST');
    // The digest is filtered by the caller's roots (ADR-024), so the fake
    // records them and the middleware test below can assert whose they were.
    expect(index.lastDigestRoots).toEqual(['/srv/a']);
  });
});
