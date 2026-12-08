/**
 * Order projection: which customer gets what on a delivery date, from subscriptions (daily,
 * alternate days, custom weekdays), skips, vacation pauses and one-off add-ons.
 * Pure functions over a preloaded "world" so one load can serve a date range.
 */
import { and, gte, inArray, lte, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { addOns, customers, products, skips, subscriptions } from '../../db/schema.js';
import { daysBetween, weekday } from '../../lib/time.js';

export type SubRow = typeof subscriptions.$inferSelect;
export type ProductRow = typeof products.$inferSelect;
export type CustomerRow = typeof customers.$inferSelect;
type AddOnRow = typeof addOns.$inferSelect;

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
export async function loadWorld(db: Db, from: string, to: string, customerIds?: string[]): Promise<World> {
  const custFilter = customerIds ? inArray(customers.id, customerIds) : undefined;
  const custRows = await db.select().from(customers).where(custFilter);
  const subRows = await db
    .select()
    .from(subscriptions)
    .where(
      and(
        ne(subscriptions.status, 'cancelled'),
        lte(subscriptions.startDate, to),
        customerIds ? inArray(subscriptions.customerId, customerIds) : undefined,
      ),
    );
  const subIds = subRows.map((s) => s.id);
  const skipRows = subIds.length
    ? await db
        .select({ subscriptionId: skips.subscriptionId, date: skips.date })
        .from(skips)
        .where(and(inArray(skips.subscriptionId, subIds), gte(skips.date, from), lte(skips.date, to)))
    : [];
  const addOnRows = await db
    .select()
    .from(addOns)
    .where(and(gte(addOns.date, from), lte(addOns.date, to), customerIds ? inArray(addOns.customerId, customerIds) : undefined));
  const prodRows = await db.select().from(products);
  return {
    customers: new Map(custRows.map((c) => [c.id, c])),
    products: new Map(prodRows.map((p) => [p.id, p])),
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
    let o = byCustomer.get(c.id);
    if (!o) {
      o = { customerId: c.id, riderId: c.riderId, routeSequence: c.routeSequence ?? 0, paymentMode: c.paymentMode, items: [], amount: 0, held: [] };
      byCustomer.set(c.id, o);
    }
    return o;
  };
  for (const s of world.subs) {
    const c = world.customers.get(s.customerId);
    const p = world.products.get(s.productId);
    if (!c || !p || (requireRider && !c.riderId)) continue;
    if (s.status === 'cancelled' || !frequencyMatches(s, date)) continue;
    const skipped = world.skipKeys.has(`${s.id}|${date}`);
    if (inPause(s, date) || skipped) {
      get(c).held.push({
        subscriptionId: s.id,
        productId: p.id,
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
      productId: p.id,
      productName: p.name,
      unit: p.unit,
      qty: s.quantity,
      unitPrice: unitPriceFor(s, p, date),
      addOn: false,
      subscriptionId: s.id,
      returnable: p.returnableBottle,
    });
  }
  for (const a of world.addOns) {
    if (a.date !== date) continue;
    const c = world.customers.get(a.customerId);
    const p = world.products.get(a.productId);
    if (!c || !p || !p.isActive || (requireRider && !c.riderId)) continue;
    get(c).items.push({
      productId: p.id,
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

export async function projectOrders(db: Db, date: string, customerIds?: string[]) {
  return projectDate(await loadWorld(db, date, date, customerIds), date);
}

