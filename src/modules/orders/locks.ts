/**
 * Cutoff and demand lock, derived from the server clock (no cron).
 *
 * A delivery date D locks at the order cutoff on D-1 (default 20:00 IST). The first request
 * after that instant writes a demand_locks row and generates D's orders in one transaction.
 * The lock row is never removed, so the sheet stays locked even if the cutoff setting changes.
 */
import { and, desc, eq, gte, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { demandLocks, orderItems, orders } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { newId } from '../../lib/ids.js';
import { addDays, cutoffInstant, istDate, toIstIso } from '../../lib/time.js';
import { getSettings } from '../settings/store.js';
import { projectOrders } from './projection.js';

/** Insert the orders of a date from the current subscriptions. Idempotent per (customer, date). */
export async function generateOrders(tx: Db, date: string, at: Date) {
  const projected = await projectOrders(tx, date);
  for (const p of projected) {
    if (!p.items.length) continue;
    const id = newId();
    const inserted = await tx
      .insert(orders)
      .values({
        id,
        customerId: p.customerId,
        date,
        riderId: p.riderId,
        routeSequence: p.routeSequence,
        amount: p.amount,
        paymentMode: p.paymentMode,
        status: 'pending',
        bottlesDue: p.items.filter((i) => i.returnable).reduce((s, i) => s + i.qty, 0),
        cashDue: p.paymentMode === 'cod' ? p.amount : null,
        createdAt: at,
      })
      .onConflictDoNothing()
      .returning({ id: orders.id });
    if (!inserted.length) continue;
    await tx.insert(orderItems).values(
      p.items.map((i) => ({
        id: newId(),
        orderId: id,
        productId: i.productId,
        productName: i.productName,
        unit: i.unit,
        qty: i.qty,
        unitPrice: i.unitPrice,
        addOn: i.addOn,
        subscriptionId: i.subscriptionId,
        returnable: i.returnable,
      })),
    );
  }
}

/** Lock (and generate orders for) every date up to tomorrow whose cutoff has passed. */
export async function ensureLocks(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const today = istDate(now);
  const tomorrow = addDays(today, 1);
  const settings = await getSettings(ctx.db);
  const [last] = await ctx.db.select({ d: demandLocks.deliveryDate }).from(demandLocks).orderBy(desc(demandLocks.deliveryDate)).limit(1);
  // Catch up at most a week if the server was down; a fresh database starts today.
  let d = last ? (addDays(last.d, 1) > addDays(today, -7) ? addDays(last.d, 1) : addDays(today, -7)) : today;
  for (; d <= tomorrow; d = addDays(d, 1)) {
    const cutoff = cutoffInstant(d, settings.orderCutoffTime);
    if (now < cutoff) break;
    const date = d;
    await ctx.db.transaction(async (tx) => {
      const ins = await tx
        .insert(demandLocks)
        .values({ deliveryDate: date, lockedAt: cutoff, generatedAt: now })
        .onConflictDoNothing()
        .returning();
      if (ins.length) await generateOrders(tx, date, now);
    });
  }
}

export async function lockedDates(db: Db, from: string, to: string): Promise<Map<string, Date>> {
  const rows = await db
    .select()
    .from(demandLocks)
    .where(and(gte(demandLocks.deliveryDate, from), lte(demandLocks.deliveryDate, to)));
  return new Map(rows.map((r) => [r.deliveryDate, r.lockedAt]));
}

export interface LockInfo {
  locked: boolean;
  lockedAt: string | null;
  cutoffAt: string;
}

/** Lock state of a delivery date. Call ensureLocks first. */
export async function lockInfo(ctx: Ctx, date: string): Promise<LockInfo> {
  const settings = await getSettings(ctx.db);
  const [row] = await ctx.db.select().from(demandLocks).where(eq(demandLocks.deliveryDate, date));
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
