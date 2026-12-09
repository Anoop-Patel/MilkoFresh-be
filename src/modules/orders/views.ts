import type { Models, OrderDoc, OrderItem } from '../../db/models.js';
import type { Ctx } from '../../context.js';
import { addDays, dateRange, istDate, lockoutInstant, to12h, toIstIso } from '../../lib/time.js';
import { getSettings } from '../settings/store.js';
import { ensureLocks, lockedDates } from './locks.js';
import { loadWorld, projectDate, type HeldBack } from './projection.js';
import type { CustomerOrder, DeliveryStatus, NotDeliveredReason, Settings } from '../../types/api.js';

export type OrderRow = OrderDoc;
export type OrderItemRow = OrderItem;
/** Orders embed their items */
export type OrderWithItems = OrderDoc;

/**
 * Status as the clients see it: a stop still pending at the rider lockout reads as
 * not delivered / missed_delivery_window (derived from the clock, nothing is written).
 */
export function effectiveState(o: Pick<OrderRow, 'status' | 'reason' | 'markedAt' | 'date'>, now: Date, s: Settings) {
  const lockout = lockoutInstant(o.date, s.riderLockoutTime);
  if (o.status === 'pending' && now >= lockout) {
    return { status: 'not_delivered' as DeliveryStatus, reason: 'missed_delivery_window' as NotDeliveredReason, markedAt: lockout, missed: true };
  }
  return {
    status: o.status as DeliveryStatus,
    reason: (o.reason ?? undefined) as NotDeliveredReason | undefined,
    markedAt: o.markedAt ?? undefined,
    missed: false,
  };
}

export async function loadOrders(db: Models, filter: Record<string, unknown>): Promise<OrderWithItems[]> {
  return db.Order.find(filter).sort({ date: 1, routeSequence: 1 }).lean();
}

function heldNote(held: HeldBack[]) {
  return held.map((h) => `${h.productName} ${h.unit} ${h.kind === 'paused' ? 'paused (vacation)' : 'skipped'}`).join(', ');
}

/** Order tracking for one customer over [from, to], newest first (same shape as the admin mock). */
export async function customerOrders(ctx: Ctx, customerId: string, from: string, to: string): Promise<CustomerOrder[]> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const today = istDate(now);
  const settings = await getSettings(ctx.db);
  const world = await loadWorld(ctx.db, from, to, [customerId]);
  const customer = world.customers.get(customerId);
  const riderRows = await ctx.db.Rider.find({}, { name: 1 }).lean();
  const riderName = (id: string | null) => riderRows.find((r) => r._id === id)?.name ?? null;
  const locks = await lockedDates(ctx.db, from, to);
  const materialised = await loadOrders(ctx.db, { customerId, date: { $gte: from, $lte: to } });
  const byDate = new Map(materialised.map((o) => [o.date, o]));

  const out: CustomerOrder[] = [];
  for (const date of dateRange(from, to)) {
    const projected = projectDate(world, date, { requireRider: false }).find((p) => p.customerId === customerId);
    const held = projected?.held ?? [];
    const order = byDate.get(date);
    const locked = locks.has(date) || date <= today;
    if (order) {
      const st = effectiveState(order, now, settings);
      const future = date > today;
      out.push({
        orderId: order._id,
        date,
        status: future ? 'locked' : st.status === 'skipped' ? 'skipped' : (st.status as CustomerOrder['status']),
        items: order.items.map((i) => ({ productName: i.productName, unit: i.unit, qty: i.qty, ...(i.addOn ? { addOn: true } : {}) })),
        amount: order.amount,
        charged: order.charged,
        riderName: riderName(order.riderId),
        ...(st.markedAt && !future ? { markedAt: toIstIso(st.markedAt) } : {}),
        ...(st.reason && !future ? { reason: st.reason } : {}),
        ...(order.proof && !future ? { proof: { kind: order.proof.kind, lat: order.proof.lat, lng: order.proof.lng, photoUrl: order.proof.photoUrl } } : {}),
        ...(() => {
          const note = [future ? 'Locked at cutoff, packed for delivery' : '', heldNote(held)].filter(Boolean).join(' · ');
          return note ? { note } : {};
        })(),
      });
      continue;
    }
    if (!locked && projected && projected.items.length) {
      out.push({
        orderId: `scheduled-${date}-${customerId}`,
        date,
        status: 'scheduled',
        items: projected.items.map((i) => ({ productName: i.productName, unit: i.unit, qty: i.qty, ...(i.addOn ? { addOn: true } : {}) })),
        amount: projected.amount,
        charged: false,
        riderName: riderName(customer?.riderId ?? null),
        note: [`Can change until ${to12h(settings.orderCutoffTime)} the night before`, heldNote(held)].filter(Boolean).join(' · '),
      });
      continue;
    }
    if (held.length) {
      const paused = held.find((h) => h.kind === 'paused');
      out.push({
        orderId: `${paused ? 'paused' : 'skipped'}-${date}-${customerId}`,
        date,
        status: paused ? 'paused' : 'skipped',
        items: held.map((h) => ({ productName: h.productName, unit: h.unit, qty: h.qty })),
        amount: 0,
        charged: false,
        riderName: riderName(customer?.riderId ?? null),
        note: paused ? `Vacation pause ${paused.pause!.from} to ${paused.pause!.to}` : 'Skipped',
      });
    }
  }
  return out.reverse();
}

/** Default admin window: past 7 days to the day after tomorrow */
export function adminOrderWindow(now: Date) {
  const today = istDate(now);
  return { from: addDays(today, -7), to: addDays(today, 2) };
}
