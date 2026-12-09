import type { Models, ProductDoc } from '../../db/models.js';
import type { Ctx } from '../../context.js';
import { notFound } from '../../lib/errors.js';
import { istDate, toIstIso } from '../../lib/time.js';
import { levelFor, streaksFor, tenuresFor } from '../loyalty/service.js';
import { getGrowthSettings, getSettings } from '../settings/store.js';
import { toSubscription } from '../subscriptions/service.js';
import type { Customer, Paginated, Settings } from '../../types/api.js';
import type { SubRow } from '../orders/projection.js';

type ProductRow = ProductDoc;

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
  const db: Models = ctx.db;
  const now = ctx.clock.now();
  const today = istDate(now);
  const rows = await db.Customer.find(ids ? { _id: { $in: ids } } : {}).sort({ createdAt: 1, name: 1 }).lean();
  if (!rows.length) return [];
  const custIds = rows.map((r) => r._id);
  const [riderRows, subRows, prodRows, settings, growth] = await Promise.all([
    db.Rider.find({}, { name: 1 }).lean(),
    db.Subscription.find({ customerId: { $in: custIds } }).lean(),
    db.Product.find().lean(),
    getSettings(db),
    getGrowthSettings(db),
  ]);
  const productMap = new Map(prodRows.map((p) => [p._id, p]));
  const streaks = await streaksFor(db, custIds, now, settings);
  const tenures = await tenuresFor(db, custIds, today);
  return rows.map((c) => {
    const subs = subRows.filter((s) => s.customerId === c._id).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const streak = streaks.get(c._id) ?? 0;
    return {
      id: c._id,
      name: c.name,
      phone: c.phone,
      address: c.address,
      area: c.area,
      lat: c.lat,
      lng: c.lng,
      deliveryInstructions: c.deliveryInstructions,
      walletBalance: c.walletBalance,
      paymentMode: c.paymentMode as Customer['paymentMode'],
      level: levelFor(growth, tenures.get(c._id) ?? 0, streak),
      referralCode: c.referralCode,
      dailySubscriptionCost: dailyCost(subs, productMap),
      riderId: c.riderId,
      riderName: riderRows.find((r) => r._id === c.riderId)?.name ?? null,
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

export async function customerName(db: Models, id: string) {
  const c = await db.Customer.findById(id, { name: 1 }).lean();
  if (!c) throw notFound('Customer');
  return c.name;
}
