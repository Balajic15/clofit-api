import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { BACKOFF_MS, backoff, bullQueue, memoryQueue, redisConnection } from '../src/three/queue.js';

describe('3D queue', () => {
  it('waits 10 s, then 60 s between attempts', () => {
    expect(BACKOFF_MS).toEqual([10_000, 60_000]);
    expect(backoff(1)).toBe(10_000);
    expect(backoff(2)).toBe(60_000);
    expect(backoff(5)).toBe(60_000);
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

  describe.skipIf(!process.env.TEST_REDIS_URL)('BullMQ (needs TEST_REDIS_URL)', () => {
    it('puts an avatar on the gpu queue with top priority, once', async () => {
      const { Queue } = await import('bullmq');
      const prefix = `clofit-test-${randomBytes(4).toString('hex')}`;
      const q = bullQueue({ redisUrl: process.env.TEST_REDIS_URL!, queuePrefix: prefix });
      const id = new ObjectId().toHexString();
      await q.add('avatar', id);
      await q.add('avatar', id);
      const conn = redisConnection(process.env.TEST_REDIS_URL!);
      const gpu = new Queue('gpu', { connection: conn, prefix });
      try {
        const job = await gpu.getJob(id);
        expect(job?.data).toEqual({ jobId: id, kind: 'avatar' });
        expect(job?.opts.priority).toBe(1);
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
