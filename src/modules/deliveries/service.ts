import { and, eq, inArray } from 'drizzle-orm';
import { customers, orders, riders } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { istDate, lockoutInstant, toIstIso } from '../../lib/time.js';
import { ensureLocks } from '../orders/locks.js';
import { effectiveState, loadOrders, type OrderWithItems } from '../orders/views.js';
import { getSettings } from '../settings/store.js';
import type { DeliveryStop, RouteProgress, Settings, TodayStatus } from '../../types/api.js';

export function toDeliveryStop(o: OrderWithItems, cust: { name: string; address: string }, now: Date, s: Settings): DeliveryStop {
  const st = effectiveState(o, now, s);
  return {
    orderId: o.id,
    customerId: o.customerId,
    customerName: cust.name,
    address: cust.address,
    ...(o.proof ? { proof: o.proof } : {}),
    ...(o.bottlesCollected != null ? { bottlesCollected: o.bottlesCollected } : {}),
    ...(o.cashDue != null ? { cashDue: o.cashDue } : {}),
    ...(o.cashCollected != null ? { cashCollected: o.cashCollected } : {}),
    ...(o.syncedOffline ? { syncedOffline: true } : {}),
    sequence: o.routeSequence,
    items: o.items.map((i) => ({ productName: i.productName, unit: i.unit, qty: i.qty })),
    status: st.status,
    ...(st.reason ? { reason: st.reason } : {}),
    ...(st.markedAt ? { markedAt: toIstIso(st.markedAt) } : {}),
  };
}

/** Stops of one rider for a date, in route order */
export async function routeStops(ctx: Ctx, riderId: string, date?: string): Promise<DeliveryStop[]> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const d = date ?? istDate(now);
  const settings = await getSettings(ctx.db);
  const list = await loadOrders(ctx.db, and(eq(orders.riderId, riderId), eq(orders.date, d)));
  if (!list.length) return [];
  const custs = await ctx.db
    .select({ id: customers.id, name: customers.name, address: customers.address })
    .from(customers)
    .where(inArray(customers.id, list.map((o) => o.customerId)));
  const map = new Map(custs.map((c) => [c.id, c]));
  return list
    .sort((a, b) => a.routeSequence - b.routeSequence)
    .map((o) => toDeliveryStop(o, map.get(o.customerId) ?? { name: '', address: '' }, now, settings));
}

export async function todayStatus(ctx: Ctx): Promise<TodayStatus> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const today = istDate(now);
  const settings = await getSettings(ctx.db);
  const lockoutAt = lockoutInstant(today, settings.riderLockoutTime);
  const riderRows = await ctx.db.select().from(riders);
  const todays = await ctx.db.select().from(orders).where(eq(orders.date, today));
  const routes: RouteProgress[] = riderRows
    .filter((r) => r.isActive || todays.some((o) => o.riderId === r.id))
    .map((r) => {
      const mine = todays.filter((o) => o.riderId === r.id).map((o) => ({ o, st: effectiveState(o, now, settings) }));
      const marked = mine.map((x) => x.o.markedAt).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime());
      return {
        riderId: r.id,
        riderName: r.name,
        routeName: r.routeName,
        total: mine.length,
        delivered: mine.filter((x) => x.st.status === 'delivered').length,
        pending: mine.filter((x) => x.st.status === 'pending').length,
        notDelivered: mine.filter((x) => x.st.status === 'not_delivered').length,
        lastActivityAt: marked.length ? toIstIso(marked[marked.length - 1]) : null,
      };
    });
  return { date: today, lockoutAt: toIstIso(lockoutAt), locked: now >= lockoutAt, routes };
}
