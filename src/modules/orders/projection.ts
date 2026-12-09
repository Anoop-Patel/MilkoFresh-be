/**
 * Order projection: which customer gets what on a delivery date, from subscriptions (daily,
 * alternate days, custom weekdays), skips, vacation pauses and one-off add-ons.
 * Pure functions over a preloaded "world" so one load can serve a date range.
 */
import type { AddOnDoc, CustomerDoc, Models, ProductDoc, SubscriptionDoc } from '../../db/models.js';
import { daysBetween, weekday } from '../../lib/time.js';

export type SubRow = SubscriptionDoc;
export type ProductRow = ProductDoc;
export type CustomerRow = CustomerDoc;
type AddOnRow = AddOnDoc;

/** Would the frequency put a delivery on this date (ignoring skips and pauses)? */
export function frequencyMatches(sub: Pick<SubRow, 'frequency' | 'startDate'>, date: string): boolean {
  if (date < sub.startDate) return false;
  const f = sub.frequency;
  if (f.type === 'daily') return true;
  if (f.type === 'alternate') return daysBetween(sub.startDate, date) % 2 === 0;
  return f.days.includes(weekday(date));
}

export function inPause(sub: Pick<SubRow, 'pauseFrom' | 'pauseTo'>, date: string): boolean {
  return !!sub.pauseFrom && !!sub.pauseTo && date >= sub.pauseFrom && date <= sub.pauseTo;
}

export function isDue(sub: SubRow, date: string, skipped: boolean): boolean {
  if (sub.status === 'cancelled') return false;
  if (!frequencyMatches(sub, date)) return false;
  if (inPause(sub, date)) return false;
  return !skipped;
}

export function unitPriceFor(sub: SubRow, product: ProductRow, date: string): number {
  if (sub.trialPrice != null && sub.trialUntil && date >= sub.startDate && date <= sub.trialUntil) return sub.trialPrice;
  return product.price;
}

export interface ProjectedItem {
  productId: string;
  productName: string;
  unit: string;
  qty: number;
  unitPrice: number;
  addOn: boolean;
  subscriptionId: string | null;
  returnable: boolean;
}
export interface HeldBack {
  subscriptionId: string;
  productId: string;
  productName: string;
  unit: string;
  qty: number;
  kind: 'skipped' | 'paused';
  pause?: { from: string; to: string };
}
export interface ProjectedOrder {
  customerId: string;
  riderId: string | null;
  routeSequence: number;
  paymentMode: string;
  items: ProjectedItem[];
  amount: number;
  held: HeldBack[];
}

export interface World {
  customers: Map<string, CustomerRow>;
  products: Map<string, ProductRow>;
  subs: SubRow[];
  skipKeys: Set<string>;
  addOns: AddOnRow[];
}

/** Load everything needed to project orders for dates in [from, to] */
export async function loadWorld(db: Models, from: string, to: string, customerIds?: string[]): Promise<World> {
  const byCust = customerIds ? { customerId: { $in: customerIds } } : {};
  const custRows = await db.Customer.find(customerIds ? { _id: { $in: customerIds } } : {}).lean();
  const subRows = await db.Subscription.find({ status: { $ne: 'cancelled' }, startDate: { $lte: to }, ...byCust }).lean();
  const subIds = subRows.map((s) => s._id);
  const skipRows = subIds.length ? await db.Skip.find({ subscriptionId: { $in: subIds }, date: { $gte: from, $lte: to } }, { subscriptionId: 1, date: 1 }).lean() : [];
  const addOnRows = await db.AddOn.find({ date: { $gte: from, $lte: to }, ...byCust }).lean();
  const prodRows = await db.Product.find().lean();
  return {
    customers: new Map(custRows.map((c) => [c._id, c])),
    products: new Map(prodRows.map((p) => [p._id, p])),
    subs: subRows,
    skipKeys: new Set(skipRows.map((s) => `${s.subscriptionId}|${s.date}`)),
    addOns: addOnRows,
  };
}

/**
 * Orders for one date. Customers without a rider are left out (they cannot be delivered, same as
 * the admin mock's demand sheet). Inactive products are not delivered.
 */
export function projectDate(world: World, date: string, opts: { requireRider?: boolean } = {}): ProjectedOrder[] {
  const requireRider = opts.requireRider ?? true;
  const byCustomer = new Map<string, ProjectedOrder>();
  const get = (c: CustomerRow) => {
    let o = byCustomer.get(c._id);
    if (!o) {
      o = { customerId: c._id, riderId: c.riderId, routeSequence: c.routeSequence ?? 0, paymentMode: c.paymentMode, items: [], amount: 0, held: [] };
      byCustomer.set(c._id, o);
    }
    return o;
  };
  for (const s of world.subs) {
    const c = world.customers.get(s.customerId);
    const p = world.products.get(s.productId);
    if (!c || !p || (requireRider && !c.riderId)) continue;
    if (s.status === 'cancelled' || !frequencyMatches(s, date)) continue;
    const skipped = world.skipKeys.has(`${s._id}|${date}`);
    if (inPause(s, date) || skipped) {
      get(c).held.push({
        subscriptionId: s._id,
        productId: p._id,
        productName: p.name,
        unit: p.unit,
        qty: s.quantity,
        kind: inPause(s, date) ? 'paused' : 'skipped',
        ...(inPause(s, date) ? { pause: { from: s.pauseFrom!, to: s.pauseTo! } } : {}),
      });
      continue;
    }
    if (!p.isActive) continue;
    get(c).items.push({
      productId: p._id,
      productName: p.name,
      unit: p.unit,
      qty: s.quantity,
      unitPrice: unitPriceFor(s, p, date),
      addOn: false,
      subscriptionId: s._id,
      returnable: p.returnableBottle,
    });
  }
  for (const a of world.addOns) {
    if (a.date !== date) continue;
    const c = world.customers.get(a.customerId);
    const p = world.products.get(a.productId);
    if (!c || !p || !p.isActive || (requireRider && !c.riderId)) continue;
    get(c).items.push({
      productId: p._id,
      productName: p.name,
      unit: p.unit,
      qty: a.qty,
      unitPrice: a.unitPrice ?? p.price,
      addOn: true,
      subscriptionId: null,
      returnable: p.returnableBottle,
    });
  }
  const out = [...byCustomer.values()];
  for (const o of out) o.amount = o.items.reduce((s, i) => s + i.qty * i.unitPrice, 0);
  return out.sort((a, b) => (a.riderId ?? '').localeCompare(b.riderId ?? '') || a.routeSequence - b.routeSequence);
}

export async function projectOrders(db: Models, date: string, customerIds?: string[]) {
  return projectDate(await loadWorld(db, date, date, customerIds), date);
}

