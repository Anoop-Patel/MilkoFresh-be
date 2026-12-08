import { asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { customers, products, riders, subscriptions } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { notFound } from '../../lib/errors.js';
import { istDate, toIstIso } from '../../lib/time.js';
import { levelFor, streaksFor, tenuresFor } from '../loyalty/service.js';
import { getGrowthSettings, getSettings } from '../settings/store.js';
import { toSubscription } from '../subscriptions/service.js';
import type { Customer, Paginated, Settings } from '../../types/api.js';
import type { SubRow } from '../orders/projection.js';

type ProductRow = typeof products.$inferSelect;

/** Average daily cost of the non-cancelled subscriptions (daily = 7/7, alternate = 3.5/7, weekdays = n/7) */
export function dailyCost(subs: SubRow[], productMap: Map<string, ProductRow>): number {
  return subs
    .filter((s) => s.status !== 'cancelled')
    .reduce((sum, s) => {
      const p = productMap.get(s.productId);
      if (!p) return sum;
      const perWeek = s.frequency.type === 'daily' ? 7 : s.frequency.type === 'alternate' ? 3.5 : s.frequency.days.length;
      return sum + Math.round((p.price * s.quantity * perWeek) / 7);
    }, 0);
}

export const isLowBalance = (c: Pick<Customer, 'dailySubscriptionCost' | 'walletBalance'>, s: Settings) =>
  c.dailySubscriptionCost > 0 && c.walletBalance < c.dailySubscriptionCost * s.lowBalanceDays;

/** Build full Customer views (subscriptions, rider, streak, level) for the given ids, or everyone */
export async function customerViews(ctx: Ctx, ids?: string[]): Promise<Customer[]> {
  const db: Db = ctx.db;
  const now = ctx.clock.now();
  const today = istDate(now);
  const rows = await db
    .select()
    .from(customers)
    .where(ids ? inArray(customers.id, ids) : undefined)
    .orderBy(asc(customers.createdAt), asc(customers.name));
  if (!rows.length) return [];
  const custIds = rows.map((r) => r.id);
  const [riderRows, subRows, prodRows, settings, growth] = await Promise.all([
    db.select({ id: riders.id, name: riders.name }).from(riders),
    db.select().from(subscriptions).where(inArray(subscriptions.customerId, custIds)),
    db.select().from(products),
    getSettings(db),
    getGrowthSettings(db),
  ]);
  const productMap = new Map(prodRows.map((p) => [p.id, p]));
  const streaks = await streaksFor(db, custIds, now, settings);
  const tenures = await tenuresFor(db, custIds, today);
  return rows.map((c) => {
    const subs = subRows.filter((s) => s.customerId === c.id).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const streak = streaks.get(c.id) ?? 0;
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      address: c.address,
      area: c.area,
      lat: c.lat,
      lng: c.lng,
      deliveryInstructions: c.deliveryInstructions,
      walletBalance: c.walletBalance,
      paymentMode: c.paymentMode as Customer['paymentMode'],
      level: levelFor(growth, tenures.get(c.id) ?? 0, streak),
      referralCode: c.referralCode,
      dailySubscriptionCost: dailyCost(subs, productMap),
      riderId: c.riderId,
      riderName: riderRows.find((r) => r.id === c.riderId)?.name ?? null,
      routeSequence: c.routeSequence,
      streakDays: streak,
      bottlesDue: c.bottlesDue,
      subscriptions: subs.map((s) => toSubscription(s, productMap.get(s.productId) ?? { name: '', unit: '' }, today)),
      createdAt: toIstIso(c.createdAt),
    };
  });
}

export async function getCustomer(ctx: Ctx, id: string): Promise<Customer> {
  const [c] = await customerViews(ctx, [id]);
  if (!c) throw notFound('Customer');
  return c;
}

export interface CustomerQuery {
  search?: string;
  riderId?: string;
  lowBalance?: string | boolean;
  page?: string | number;
  pageSize?: string | number;
}

export async function listCustomers(ctx: Ctx, q: CustomerQuery): Promise<Paginated<Customer>> {
  const settings = await getSettings(ctx.db);
  const search = String(q.search ?? '').trim().toLowerCase();
  const page = Math.max(1, Number(q.page ?? 1) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 50) || 50));
  let list = await customerViews(ctx);
  if (search)
    list = list.filter(
      (c) => c.name.toLowerCase().includes(search) || c.phone.includes(search) || c.address.toLowerCase().includes(search),
    );
  if (q.riderId) list = list.filter((c) => (q.riderId === 'none' ? !c.riderId : c.riderId === q.riderId));
  if (q.lowBalance === true || q.lowBalance === 'true') list = list.filter((c) => isLowBalance(c, settings));
  return { items: list.slice((page - 1) * pageSize, page * pageSize), total: list.length, page, pageSize };
}

export async function customerName(db: Db, id: string) {
  const [c] = await db.select({ name: customers.name }).from(customers).where(eq(customers.id, id));
  if (!c) throw notFound('Customer');
  return c.name;
}
