/** GPU time per calendar month (UTC), so 3D stops before it runs past the free credits. */
import type { Db } from '../db.js';

export function month(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** The UTC day, kept beside the months in gpu_usage ("YYYY-MM-DD" vs "YYYY-MM"). */
export function day(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export async function addGpu(db: Db, seconds: number, usdPerSecond: number, now: Date): Promise<void> {
  if (!(seconds > 0)) return;
  const inc = { $inc: { seconds, usd: seconds * usdPerSecond } };
  await db.gpuUsage.updateOne({ _id: month(now) }, inc, { upsert: true });
  await db.gpuUsage.updateOne({ _id: day(now) }, inc, { upsert: true });
}

/** True once today's GPU seconds have reached the daily allowance (a free ZeroGPU Space's quota). 0 = no limit. */
export async function overDaily(db: Db, capSeconds: number, now: Date): Promise<boolean> {
  if (!(capSeconds > 0)) return false;
  const doc = await db.gpuUsage.findOne({ _id: day(now) });
  return (doc?.seconds ?? 0) >= capSeconds;
}

/** Midnight UTC after now, when a new daily allowance starts. */
export function nextDay(now: Date): Date {
  const d = new Date(now);
  d.setUTCHours(24, 0, 0, 0);
  return d;
}

/** True once this month's spend has reached the cap. A cap of 0 switches new GPU work off. */
export async function overBudget(db: Db, capUsd: number, now: Date): Promise<boolean> {
  const doc = await db.gpuUsage.findOne({ _id: month(now) });
  return (doc?.usd ?? 0) >= capUsd;
}
