import { and, asc, desc, eq, gte, inArray, lt, lte, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customers, orders, riders, riderSyncEvents } from '../../db/schema.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { addDays, dateRange, istDate, istInstant, lockoutInstant, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { diff, writeAudit } from '../audit/service.js';
import { ensureLocks } from '../orders/locks.js';
import { effectiveState, type OrderRow } from '../orders/views.js';
import { getSettings } from '../settings/store.js';
import type { Rider, RiderLeaderboardRow, RiderRoute, RiderShift, RiderSyncEvent, Settings, SyncDecision } from '../../types/api.js';

type RiderRow = typeof riders.$inferSelect;

async function customerCounts(ctx: Ctx) {
  const rows = await ctx.db
    .select({ riderId: customers.riderId, n: sql<number>`count(*)::int` })
    .from(customers)
    .groupBy(customers.riderId);
  return new Map(rows.map((r) => [r.riderId, r.n]));
}

const toRider = (r: RiderRow, count: number): Rider => ({
  id: r.id,
  name: r.name,
  phone: r.phone,
  isActive: r.isActive,
  routeName: r.routeName,
  customerCount: count,
  createdAt: toIstIso(r.createdAt),
});

export async function listRiders(ctx: Ctx): Promise<Rider[]> {
  const [rows, counts] = await Promise.all([ctx.db.select().from(riders).orderBy(asc(riders.createdAt), asc(riders.name)), customerCounts(ctx)]);
  return rows.map((r) => toRider(r, counts.get(r.id) ?? 0));
}

const riderSchema = z.object({
  name: z.string().trim().min(1, 'Name and a 10 digit phone are required'),
  phone: z.string().regex(/^\d{10}$/, 'Name and a 10 digit phone are required'),
  routeName: z.string().trim().default(''),
  isActive: z.boolean().default(true),
});

export async function createRider(ctx: Ctx, body: unknown, actor: Actor): Promise<Rider> {
  const b = parse(riderSchema, body);
  return ctx.db.transaction(async (tx) => {
    const [dupe] = await tx.select({ id: riders.id }).from(riders).where(eq(riders.phone, b.phone));
    if (dupe) throw badRequest('A rider with this phone already exists');
    const now = ctx.clock.now();
    const [row] = await tx.insert(riders).values({ id: newId(), ...b, createdAt: now }).returning();
    await writeAudit(tx, now, actor, { action: 'rider.create', entity: { type: 'rider', id: row.id, label: row.name }, summary: `Added rider ${row.name}` });
    return toRider(row, 0);
  });
}

export async function updateRider(ctx: Ctx, id: string, body: unknown, actor: Actor): Promise<Rider> {
  const patch = parse(
    z.object({
      name: z.string().trim().min(1),
      phone: z.string().regex(/^\d{10}$/, 'Phone must be 10 digits'),
      routeName: z.string().trim(),
      isActive: z.boolean(),
    }).partial(),
    body ?? {},
  );
  const result = await ctx.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(riders).where(eq(riders.id, id));
    if (!cur) throw notFound('Rider');
    if (patch.phone && patch.phone !== cur.phone) {
      const [dupe] = await tx.select({ id: riders.id }).from(riders).where(and(eq(riders.phone, patch.phone), ne(riders.id, id)));
      if (dupe) throw badRequest('A rider with this phone already exists');
    }
    const [row] = Object.keys(patch).length ? await tx.update(riders).set(patch).where(eq(riders.id, id)).returning() : [cur];
    const changes = diff(cur as unknown as Record<string, unknown>, patch);
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'rider.update',
      entity: { type: 'rider', id, label: row.name },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved rider (no change)',
      changes,
    });
    return row;
  });
  return toRider(result, (await customerCounts(ctx)).get(id) ?? 0);
}

export async function getRoute(ctx: Ctx, riderId: string): Promise<RiderRoute> {
  const [r] = await ctx.db.select({ id: riders.id }).from(riders).where(eq(riders.id, riderId));
  if (!r) throw notFound('Rider');
  const rows = await ctx.db.select().from(customers).where(eq(customers.riderId, riderId)).orderBy(asc(customers.routeSequence));
  return {
    riderId,
    stops: rows.map((c) => ({ customerId: c.id, customerName: c.name, address: c.address, area: c.area, sequence: c.routeSequence ?? 0 })),
  };
}

/**
 * Replace a rider's ordered stop list. Customers dropped from the list become unassigned.
 * Applies to orders generated from now on; dates already locked keep the rider they were packed for.
 */
export async function assignRoute(ctx: Ctx, riderId: string, body: unknown, actor: Actor): Promise<RiderRoute> {
  const b = parse(z.object({ customerIds: z.array(z.string().min(1)) }), body);
  if (new Set(b.customerIds).size !== b.customerIds.length) throw badRequest('A customer appears twice in the route');
  await ctx.db.transaction(async (tx) => {
    const [r] = await tx.select().from(riders).where(eq(riders.id, riderId));
    if (!r) throw notFound('Rider');
    const before = await tx.select({ id: customers.id }).from(customers).where(eq(customers.riderId, riderId)).orderBy(asc(customers.routeSequence));
    if (b.customerIds.length) {
      const found = await tx.select({ id: customers.id }).from(customers).where(inArray(customers.id, b.customerIds));
      const missing = b.customerIds.find((id) => !found.some((f) => f.id === id));
      if (missing) throw notFound(`Customer ${missing}`);
    }
    for (const c of before) if (!b.customerIds.includes(c.id)) await tx.update(customers).set({ riderId: null, routeSequence: null }).where(eq(customers.id, c.id));
    for (const [i, id] of b.customerIds.entries()) await tx.update(customers).set({ riderId, routeSequence: i + 1 }).where(eq(customers.id, id));
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'route.assign',
      entity: { type: 'rider', id: riderId, label: r.name },
      summary: `Route set to ${b.customerIds.length} stops`,
      changes: [{ field: 'customerIds', from: before.map((c) => c.id), to: b.customerIds }],
    });
  });
  return getRoute(ctx, riderId);
}

// ---------- Shifts & leaderboard ----------

export function shiftFor(rider: RiderRow, date: string, list: OrderRow[], now: Date, s: Settings): RiderShift {
  const lockout = lockoutInstant(date, s.riderLockoutTime);
  const states = list.map((o) => ({ o, st: effectiveState(o, now, s) }));
  const actual = states.filter((x) => !x.st.missed && x.o.markedAt).map((x) => x.o.markedAt!.getTime()).sort((a, b) => a - b);
  const pending = states.filter((x) => x.st.status === 'pending').length;
  const missed = states.some((x) => x.st.missed);
  const finished = list.length > 0 && pending === 0 && !missed && actual.length > 0;
  const finishedAt = finished ? new Date(actual[actual.length - 1]) : null;
  return {
    riderId: rider.id,
    riderName: rider.name,
    routeName: rider.routeName,
    date,
    stops: list.length,
    delivered: states.filter((x) => x.st.status === 'delivered').length,
    notDelivered: states.filter((x) => x.st.status === 'not_delivered').length,
    pending,
    codDue: states.filter((x) => x.o.paymentMode === 'cod' && x.st.status !== 'not_delivered').reduce((sum, x) => sum + (x.o.cashDue ?? 0), 0),
    codCollected: list.reduce((sum, o) => sum + (o.cashCollected ?? 0), 0),
    bottlesDue: list.reduce((sum, o) => sum + o.bottlesDue, 0),
    bottlesCollected: list.reduce((sum, o) => sum + (o.bottlesCollected ?? 0), 0),
    startedAt: actual.length ? toIstIso(new Date(actual[0])) : null,
    finishedAt: finishedAt ? toIstIso(finishedAt) : null,
    minutesBeforeLockout: finishedAt ? Math.floor((lockout.getTime() - finishedAt.getTime()) / 60_000) : null,
  };
}

export async function shifts(ctx: Ctx, date?: string): Promise<RiderShift[]> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const d = date ?? istDate(now);
  const settings = await getSettings(ctx.db);
  const [riderRows, list] = await Promise.all([ctx.db.select().from(riders).orderBy(asc(riders.createdAt)), ctx.db.select().from(orders).where(eq(orders.date, d))]);
  return riderRows
    .filter((r) => r.isActive || list.some((o) => o.riderId === r.id))
    .map((r) => shiftFor(r, d, list.filter((o) => o.riderId === r.id), now, settings));
}

export async function leaderboard(ctx: Ctx, days = 30): Promise<RiderLeaderboardRow[]> {
  await ensureLocks(ctx);
  const n = Math.min(365, Math.max(1, Math.floor(days) || 30));
  const now = ctx.clock.now();
  const today = istDate(now);
  const from = addDays(today, -(n - 1));
  const settings = await getSettings(ctx.db);
  const riderRows = await ctx.db.select().from(riders);
  const list = await ctx.db.select().from(orders).where(and(gte(orders.date, from), lte(orders.date, today)));
  const rows = riderRows.map((r) => {
    const mine = list.filter((o) => o.riderId === r.id);
    const worked = dateRange(from, today)
      .map((d) => ({ d, list: mine.filter((o) => o.date === d) }))
      .filter((x) => x.list.length)
      .map((x) => shiftFor(r, x.d, x.list, now, settings));
    const finished = worked.filter((w) => w.minutesBeforeLockout != null);
    const early = (w: RiderShift) => (w.minutesBeforeLockout ?? -1) >= 15;
    let streak = 0;
    for (const w of [...worked].reverse()) {
      if (w.date === today && w.pending > 0) continue; // today still in progress
      if (early(w)) streak++;
      else break;
    }
    const stops = worked.reduce((s, w) => s + w.stops, 0);
    return {
      rank: 0,
      riderId: r.id,
      riderName: r.name,
      routeName: r.routeName,
      daysWorked: worked.length,
      earlyFinishDays: worked.filter(early).length,
      avgMinutesBeforeLockout: finished.length ? Math.round(finished.reduce((s, w) => s + w.minutesBeforeLockout!, 0) / finished.length) : 0,
      deliveryRate: stops ? worked.reduce((s, w) => s + w.delivered, 0) / stops : 0,
      streak,
    };
  });
  rows.sort((a, b) => b.earlyFinishDays - a.earlyFinishDays || b.deliveryRate - a.deliveryRate || b.avgMinutesBeforeLockout - a.avgMinutesBeforeLockout);
  rows.forEach((r, i) => (r.rank = i + 1));
  return rows;
}

// ---------- Sync events ----------

export async function listSyncEvents(ctx: Ctx, q: { date?: string; decision?: string }): Promise<RiderSyncEvent[]> {
  const date = q.date ?? istDate(ctx.clock.now());
  const where = [gte(riderSyncEvents.receivedAt, istInstant(date, '00:00')), lt(riderSyncEvents.receivedAt, istInstant(addDays(date, 1), '00:00'))];
  if (q.decision) where.push(eq(riderSyncEvents.decision, q.decision));
  const rows = await ctx.db
    .select({ e: riderSyncEvents, riderName: riders.name, customerName: customers.name })
    .from(riderSyncEvents)
    .leftJoin(riders, eq(riders.id, riderSyncEvents.riderId))
    .leftJoin(orders, eq(orders.id, riderSyncEvents.orderId))
    .leftJoin(customers, eq(customers.id, orders.customerId))
    .where(and(...where))
    .orderBy(desc(riderSyncEvents.receivedAt));
  return rows.map(({ e, riderName, customerName }) => ({
    id: e.id,
    actionId: e.actionId,
    riderId: e.riderId,
    riderName: riderName ?? '',
    orderId: e.orderId,
    customerName: customerName ?? '',
    action: e.action as RiderSyncEvent['action'],
    deviceTime: toIstIso(e.deviceTime),
    receivedAt: toIstIso(e.receivedAt),
    correctedTime: toIstIso(e.correctedTime),
    clockSkewSeconds: e.clockSkewSeconds,
    queuedOffline: e.queuedOffline,
    decision: e.decision as SyncDecision,
    reason: e.reason,
  }));
}
