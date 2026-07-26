import { describe, expect, it } from 'vitest';

import { KeyedQueue, QueueOverflowError, Semaphore } from './queue.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('KeyedQueue', () => {
  it('runs jobs for the same key strictly one at a time', async () => {
    const queue = new KeyedQueue();
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const job = (label: string, delay: number) => async (): Promise<void> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(delay);
      order.push(label);
      inFlight -= 1;
    };

    await Promise.all([
      queue.run('chat', job('a', 20)),
      queue.run('chat', job('b', 1)),
      queue.run('chat', job('c', 1)),
    ]);

    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxInFlight).toBe(1);
  });

  it('runs different keys concurrently', async () => {
    const queue = new KeyedQueue();
    let concurrent = 0;
    let max = 0;
    const job = async (): Promise<void> => {
      concurrent += 1;
      max = Math.max(max, concurrent);
      await sleep(10);
      concurrent -= 1;
    };
    await Promise.all([queue.run('a', job), queue.run('b', job), queue.run('c', job)]);
    expect(max).toBe(3);
  });

  it('propagates results and does not let a failure poison the key', async () => {
    const queue = new KeyedQueue();
    await expect(
      queue.run('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(queue.run('k', async () => 42)).resolves.toBe(42);
  });

  it('drops idle keys so the map cannot leak', async () => {
    const queue = new KeyedQueue();
    await queue.run('gone', async () => undefined);
    expect(queue.activeKeys()).toBe(0);
    expect(queue.pending()).toBe(0);
    expect(queue.size('gone')).toBe(0);
  });

  it('rejects when the per-key backlog is full', async () => {
    const queue = new KeyedQueue({ maxQueueDepth: 2 });
    const first = queue.run('k', () => sleep(15));
    const second = queue.run('k', () => sleep(1));
    expect(queue.size('k')).toBe(2);
    await expect(queue.run('k', () => sleep(1))).rejects.toBeInstanceOf(QueueOverflowError);
    await Promise.all([first, second]);
    // backlog drains, so the key accepts work again
    await expect(queue.run('k', async () => 'ok')).resolves.toBe('ok');
  });

  it('drain resolves once everything is idle', async () => {
    const queue = new KeyedQueue();
    void queue.run('a', () => sleep(10));
    void queue.run('b', () => sleep(15));
    await queue.drain();
    expect(queue.pending()).toBe(0);
  });
});

describe('Semaphore', () => {
  it('caps concurrency', async () => {
    const sem = new Semaphore(2);
    let concurrent = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        sem.run(async () => {
          concurrent += 1;
          max = Math.max(max, concurrent);
          await sleep(5);
          concurrent -= 1;
        }),
      ),
    );
    expect(max).toBe(2);
    expect(sem.available).toBe(2);
  });

  it('releases the permit even when the task throws', async () => {
    const sem = new Semaphore(1);
    await expect(
      sem.run(async () => {
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');
    expect(sem.available).toBe(1);
  });

  it('rejects an invalid permit count', () => {
    expect(() => new Semaphore(0)).toThrow();
  });
});
