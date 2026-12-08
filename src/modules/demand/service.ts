import { and, eq, gte, inArray, lt } from 'drizzle-orm';
import { addOns, orders, products, riders, skips, subscriptions } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { addDays, cutoffInstant, istDate, WEEKDAY_NAMES, weekday } from '../../lib/time.js';
import { ensureLocks, lockInfo } from '../orders/locks.js';
import { loadWorld, projectDate } from '../orders/projection.js';
import { loadOrders } from '../orders/views.js';
import { getSettings } from '../settings/store.js';
import type { DemandForecast, DemandLine, DemandSheet, ForecastLine } from '../../types/api.js';

interface SheetOrder {
  customerId: string;
  riderId: string | null;
  items: { productId: string; qty: number; addOn: boolean }[];
}

/**
 * Procurement and packing sheet for a delivery date. Once locked it is read from the orders
 * generated at the cutoff (a snapshot); before that it is projected live from subscriptions.
 */
export async function demandSheet(ctx: Ctx, date: string): Promise<DemandSheet> {
  await ensureLocks(ctx);
  const info = await lockInfo(ctx, date);
  const world = await loadWorld(ctx.db, date, date);
  const projected = projectDate(world, date);
  let list: SheetOrder[];
  if (info.locked) {
    const rows = await loadOrders(ctx.db, eq(orders.date, date));
    list = rows.map((o) => ({ customerId: o.customerId, riderId: o.riderId, items: o.items.map((i) => ({ productId: i.productId, qty: i.qty, addOn: i.addOn })) }));
  } else {
    list = projected.filter((p) => p.items.length).map((p) => ({ customerId: p.customerId, riderId: p.riderId, items: p.items }));
  }
  const prodRows = await ctx.db.select().from(products);
  const lines = new Map<string, DemandLine>();
  const line = (productId: string) => {
    let l = lines.get(productId);
    if (!l) {
      const p = prodRows.find((x) => x.id === productId);
      l = { productId, productName: p?.name ?? '', unit: p?.unit ?? '', subscriptionQty: 0, addOnQty: 0, totalQty: 0, skippedQty: 0 };
      lines.set(productId, l);
    }
    return l;
  };
  const byRider = new Map<string, Map<string, number>>();
  for (const o of list) {
    for (const i of o.items) {
      if (i.addOn) line(i.productId).addOnQty += i.qty;
      else line(i.productId).subscriptionQty += i.qty;
      if (o.riderId) {
        const m = byRider.get(o.riderId) ?? new Map<string, number>();
        m.set(i.productId, (m.get(i.productId) ?? 0) + i.qty);
        byRider.set(o.riderId, m);
      }
    }
  }
  for (const p of projected) for (const h of p.held) line(h.productId).skippedQty += h.qty;
  const riderRows = await ctx.db.select({ id: riders.id, name: riders.name }).from(riders);
  const out = [...lines.values()].map((l) => ({ ...l, totalQty: l.subscriptionQty + l.addOnQty }));
  out.sort((a, b) => a.productName.localeCompare(b.productName) || a.unit.localeCompare(b.unit));
  return {
    deliveryDate: date,
    locked: info.locked,
    lockedAt: info.lockedAt,
    cutoffAt: info.cutoffAt,
    lines: out,
    totalOrders: list.filter((o) => o.items.length).length,
    byRider: [...byRider.entries()].map(([riderId, m]) => ({
      riderId,
      riderName: riderRows.find((r) => r.id === riderId)?.name ?? '',
      lines: [...m.entries()].map(([productId, qty]) => ({ productId, qty })),
    })),
  };
}

export async function tomorrowSheet(ctx: Ctx) {
  return demandSheet(ctx, addDays(istDate(ctx.clock.now()), 1));
}

const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function sheetToCsv(s: DemandSheet): string {
  const rows: (string | number)[][] = [
    ['delivery_date', s.deliveryDate, 'locked', s.locked ? 'yes' : 'no', 'cutoff_at', s.cutoffAt],
    [],
    ['product_id', 'product', 'unit', 'subscription_qty', 'add_on_qty', 'total_qty', 'skipped_qty'],
    ...s.lines.map((l) => [l.productId, l.productName, l.unit, l.subscriptionQty, l.addOnQty, l.totalQty, l.skippedQty]),
    [],
    ['rider_id', 'rider', 'product', 'unit', 'qty'],
    ...s.byRider.flatMap((r) =>
      r.lines.map((l) => {
        const p = s.lines.find((x) => x.productId === l.productId);
        return [r.riderId, r.riderName, p?.productName ?? l.productId, p?.unit ?? '', l.qty];
      }),
    ),
  ];
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/**
 * Demand forecast for a delivery date.
 * committed: orders already placed (subscriptions + add-ons), minus new signups which are shown apart.
 * expectedLateAddOns / expectedSkips: on the last 4 same weekdays, how many add-ons and skips were made
 * in the window between "now" and the cutoff (same distance before that day's cutoff), averaged.
 * After the lock both are 0. A festival on the date scales the sum by its uplift. Buffer on top, rounded up.
 */
export async function forecast(ctx: Ctx, date?: string): Promise<DemandForecast> {
  const now = ctx.clock.now();
  const d = date ?? addDays(istDate(now), 1);
  const settings = await getSettings(ctx.db);
  const sheet = await demandSheet(ctx, d);
  const cutoff = cutoffInstant(d, settings.orderCutoffTime);
  const msLeft = Math.max(0, cutoff.getTime() - now.getTime());
  const weeks = [1, 2, 3, 4].map((w) => addDays(d, -7 * w)).filter((x) => x <= istDate(now));

  const lateAddOns = new Map<string, number>();
  const lateSkips = new Map<string, number>();
  if (!sheet.locked && msLeft > 0 && weeks.length) {
    for (const wd of weeks) {
      const wc = cutoffInstant(wd, settings.orderCutoffTime);
      const winStart = new Date(wc.getTime() - msLeft);
      const adds = await ctx.db
        .select({ productId: addOns.productId, qty: addOns.qty })
        .from(addOns)
        .where(and(eq(addOns.date, wd), gte(addOns.createdAt, winStart), lt(addOns.createdAt, wc)));
      for (const a of adds) lateAddOns.set(a.productId, (lateAddOns.get(a.productId) ?? 0) + a.qty / weeks.length);
      const sk = await ctx.db
        .select({ productId: subscriptions.productId, qty: subscriptions.quantity })
        .from(skips)
        .innerJoin(subscriptions, eq(subscriptions.id, skips.subscriptionId))
        .where(and(eq(skips.date, wd), gte(skips.createdAt, winStart), lt(skips.createdAt, wc)));
      for (const s of sk) lateSkips.set(s.productId, (lateSkips.get(s.productId) ?? 0) + s.qty / weeks.length);
    }
  }
  const newSubs = await ctx.db.select().from(subscriptions).where(and(eq(subscriptions.startDate, d), eq(subscriptions.status, 'active')));
  const newSignups = new Map<string, number>();
  for (const s of newSubs) newSignups.set(s.productId, (newSignups.get(s.productId) ?? 0) + s.quantity);

  const prodRows = await ctx.db.select().from(products).where(eq(products.isActive, true));
  const ids = new Set([...prodRows.map((p) => p.id), ...sheet.lines.map((l) => l.productId)]);
  const allProducts = ids.size ? await ctx.db.select().from(products).where(inArray(products.id, [...ids])) : [];
  const festival = settings.festivals.find((f) => f.date === d) ?? null;
  const lines: ForecastLine[] = allProducts
    .map((p) => {
      const committedAll = sheet.lines.find((l) => l.productId === p.id)?.totalQty ?? 0;
      const signups = Math.min(committedAll, newSignups.get(p.id) ?? 0);
      const committed = committedAll - signups;
      const late = Math.round(lateAddOns.get(p.id) ?? 0);
      const skipsExp = Math.round(lateSkips.get(p.id) ?? 0);
      const base = Math.max(0, committed + late + signups - skipsExp);
      const festivalAdjustment = festival ? Math.round((base * festival.upliftPct) / 100) : 0;
      const fc = Math.max(0, base + festivalAdjustment);
      return {
        productId: p.id,
        productName: p.name,
        unit: p.unit,
        committed,
        expectedLateAddOns: late,
        newSignups: signups,
        expectedSkips: skipsExp,
        festivalAdjustment,
        forecast: fc,
        recommendedProcure: Math.ceil(fc * (1 + settings.procurementBufferPct / 100)),
      };
    })
    .filter((l) => l.committed || l.forecast || l.newSignups)
    .sort((a, b) => a.productName.localeCompare(b.productName) || a.unit.localeCompare(b.unit));

  const notes: string[] = [];
  if (sheet.locked) notes.push('Orders are locked: the forecast equals the committed quantities.');
  else notes.push(`Late add-ons and skips estimated from the last ${weeks.length} ${WEEKDAY_NAMES[weekday(d)]}s, for the ${Math.round(msLeft / 60_000)} min left before the cutoff.`);
  if (festival) notes.push(`${festival.name}: ${festival.upliftPct > 0 ? '+' : ''}${festival.upliftPct}% expected.`);
  notes.push(`Recommended procurement includes a ${settings.procurementBufferPct}% buffer, rounded up.`);
  return {
    deliveryDate: d,
    weekday: WEEKDAY_NAMES[weekday(d)],
    locked: sheet.locked,
    festival,
    bufferPct: settings.procurementBufferPct,
    lines,
    notes,
  };
}
