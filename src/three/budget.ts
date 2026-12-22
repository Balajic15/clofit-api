/** GPU time per calendar month (UTC), so 3D stops before it runs past the free credits. */
import type { Db } from '../db.js';

export function month(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export async function addGpu(db: Db, seconds: number, usdPerSecond: number, now: Date): Promise<void> {
  if (!(seconds > 0)) return;
  await db.gpuUsage.updateOne({ _id: month(now) }, { $inc: { seconds, usd: seconds * usdPerSecond } }, { upsert: true });
}

/** True once this month's spend has reached the cap. A cap of 0 switches new GPU work off. */
export async function overBudget(db: Db, capUsd: number, now: Date): Promise<boolean> {
  const doc = await db.gpuUsage.findOne({ _id: month(now) });
  return (doc?.usd ?? 0) >= capUsd;
}
