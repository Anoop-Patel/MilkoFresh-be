/**
 * Cutoff and demand lock, derived from the server clock (no cron).
 *
 * A delivery date D locks at the order cutoff on D-1 (default 20:00 IST). The first request after
 * that instant writes a demand_locks document (_id = D) and generates D's orders in the same unit.
 * The lock is never removed, so the sheet stays locked even if the cutoff setting changes later.
 * Orders are unique per (customer, date), so generation is idempotent and can be resumed if a
 * non-transactional server stopped half way (generatedAt stays null until it finishes).
 */
import type { Models } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
import type { Ctx } from '../../context.js';
import { newId } from '../../lib/ids.js';
import { addDays, cutoffInstant, istDate, toIstIso } from '../../lib/time.js';
import { getSettings } from '../settings/store.js';
import { projectOrders } from './projection.js';

/** Insert the orders of a date from the current subscriptions. Skips customers that already have one. */
export async function generateOrders(db: Models, date: string, at: Date) {
  const projected = (await projectOrders(db, date)).filter((p) => p.items.length);
  const existing = new Set((await db.Order.find({ date }, { customerId: 1 }).lean()).map((o) => o.customerId));
  const docs = projected
    .filter((p) => !existing.has(p.customerId))
    .map((p) => ({
      _id: newId(),
      customerId: p.customerId,
      date,
      riderId: p.riderId,
      routeSequence: p.routeSequence,
      amount: p.amount,
      paymentMode: p.paymentMode,
      status: 'pending',
      bottlesDue: p.items.filter((i) => i.returnable).reduce((s, i) => s + i.qty, 0),
      cashDue: p.paymentMode === 'cod' ? p.amount : null,
      items: p.items,
      createdAt: at,
    }));
  if (docs.length) await db.Order.insertMany(docs, { ordered: true });
}

/** Lock (and generate orders for) every date up to tomorrow whose cutoff has passed. */
export async function ensureLocks(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const today = istDate(now);
  const tomorrow = addDays(today, 1);
  const settings = await getSettings(ctx.db);
  const last = await ctx.db.DemandLock.findOne({ generatedAt: { $ne: null } }).sort({ _id: -1 }).lean();
  // Catch up at most a week if the server was down; a fresh database starts today.
  const weekAgo = addDays(today, -7);
  let d = last ? (addDays(last._id, 1) > weekAgo ? addDays(last._id, 1) : weekAgo) : today;
  for (; d <= tomorrow; d = addDays(d, 1)) {
    const cutoff = cutoffInstant(d, settings.orderCutoffTime);
    if (now < cutoff) break;
    const date = d;
    await withTx(ctx.mongo, async () => {
      const lock = await ctx.db.DemandLock.findById(date).lean();
      if (lock?.generatedAt) return;
      if (!lock) await ctx.db.DemandLock.create({ _id: date, lockedAt: cutoff, generatedAt: null });
      await generateOrders(ctx.db, date, now);
      await ctx.db.DemandLock.updateOne({ _id: date }, { $set: { generatedAt: now } });
    });
  }
}

export async function lockedDates(db: Models, from: string, to: string): Promise<Map<string, Date>> {
  const rows = await db.DemandLock.find({ _id: { $gte: from, $lte: to } }).lean();
  return new Map(rows.map((r) => [r._id, r.lockedAt]));
}

export interface LockInfo {
  locked: boolean;
  lockedAt: string | null;
  cutoffAt: string;
}

/** Lock state of a delivery date. Call ensureLocks first. */
export async function lockInfo(ctx: Ctx, date: string): Promise<LockInfo> {
  const settings = await getSettings(ctx.db);
  const row = await ctx.db.DemandLock.findById(date).lean();
  const today = istDate(ctx.clock.now());
  // Today and past dates are always locked, even on a database that never saw their cutoff
  const locked = !!row || date <= today;
  const cutoffAt = row?.lockedAt ?? cutoffInstant(date, settings.orderCutoffTime);
  return { locked, lockedAt: locked ? toIstIso(cutoffAt) : null, cutoffAt: toIstIso(cutoffAt) };
}

/**
 * First delivery date a customer/support change can still affect: tomorrow before the cutoff,
 * the day after tomorrow once tomorrow is locked.
 */
export async function firstOpenDate(ctx: Ctx): Promise<{ date: string; afterCutoff: boolean }> {
  await ensureLocks(ctx);
  const tomorrow = addDays(istDate(ctx.clock.now()), 1);
  const locks = await lockedDates(ctx.db, tomorrow, addDays(tomorrow, 7));
  let d = tomorrow;
  while (locks.has(d)) d = addDays(d, 1);
  return { date: d, afterCutoff: d > tomorrow };
}
