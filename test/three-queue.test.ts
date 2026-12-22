import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { BACKOFF_MS, addWithStandby, backoff, bullQueue, memoryQueue, redisConnection, redisFor } from '../src/three/queue.js';

const TEST_REDIS = process.env.TEST_REDIS_URL ?? (process.env.RUN_REDIS_TESTS === '1' ? process.env.REDIS_URLS?.split(',').at(-1) : undefined);

describe('3D queue', () => {
  it('waits 10 s, then 60 s between attempts', () => {
    expect(BACKOFF_MS).toEqual([10_000, 60_000]);
    expect(backoff(1)).toBe(10_000);
    expect(backoff(2)).toBe(60_000);
    expect(backoff(5)).toBe(60_000);
  });

  it('gives each job type its own Redis, the 4th standing by', () => {
    const four = ['r1', 'r2', 'r3', 'r4'];
    expect(['avatar', 'garment3d', 'fit', 'standby'].map((q) => redisFor(four, q as never))).toEqual(four);
    expect(['avatar', 'garment3d', 'fit', 'standby'].map((q) => redisFor(['only'], q as never))).toEqual(['only', 'only', 'only', 'only']);
    expect(['avatar', 'garment3d', 'fit', 'standby'].map((q) => redisFor(['r1', 'r2'], q as never))).toEqual(['r1', 'r2', 'r1', 'r2']);
  });

  it('adds to the standby queue when the job’s own Redis does not answer', async () => {
    const order: string[] = [];
    const hang = () => new Promise<void>(() => order.push('primary'));
    await addWithStandby(hang, async () => void order.push('standby'), 20);
    expect(order).toEqual(['primary', 'standby']);
    await expect(addWithStandby(async () => Promise.reject(new Error('down')), null, 20)).rejects.toThrow(/down/);
    await addWithStandby(async () => void order.push('ok'), async () => void order.push('never'), 20);
    expect(order).toEqual(['primary', 'standby', 'ok']);
  });

  it('the in-memory queue records each job once', async () => {
    const q = memoryQueue();
    await q.add('avatar', 'a1');
    await q.add('avatar', 'a1');
    await q.add('fit', 'f1');
    expect(q.added).toEqual([
      { kind: 'avatar', jobId: 'a1' },
      { kind: 'fit', jobId: 'f1' },
    ]);
  });

  describe.skipIf(!TEST_REDIS)('BullMQ (needs TEST_REDIS_URL, or RUN_REDIS_TESTS=1 with REDIS_URLS)', () => {
    it('puts an avatar on its queue with top priority, once', async () => {
      const { Queue } = await import('bullmq');
      const prefix = `clofit-test-${randomBytes(4).toString('hex')}`;
      const q = bullQueue({ redisUrls: [TEST_REDIS!], queuePrefix: prefix });
      const id = new ObjectId().toHexString();
      await q.add('avatar', id);
      await q.add('avatar', id);
      const conn = redisConnection(TEST_REDIS!);
      const gpu = new Queue('avatar', { connection: conn, prefix });
      try {
        const job = await gpu.getJob(id);
        expect(job?.data).toEqual({ jobId: id, kind: 'avatar' });
        expect(job?.opts.priority).toBe(1);
        expect(job?.opts.backoff).toEqual({ type: 'custom' });
        expect(job?.opts.attempts).toBe(3);
        expect(await gpu.count()).toBe(1);
      } finally {
        await gpu.obliterate({ force: true });
        await gpu.close();
        await conn.quit();
        await q.close();
      }
    });
  });
});
