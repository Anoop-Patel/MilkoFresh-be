import { and, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import { complaints, orders, payments, products, walletEntries } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { addDays, dateRange, daysBetween, istDate, istInstant, ISO_DATE, lockoutInstant } from '../../lib/time.js';
import { customerViews, isLowBalance } from '../customers/service.js';
import { tomorrowSheet } from '../demand/service.js';
import { ensureLocks } from '../orders/locks.js';
import { loadWorld, projectDate } from '../orders/projection.js';
import { effectiveState, loadOrders, type OrderWithItems } from '../orders/views.js';
import { getSettings } from '../settings/store.js';
import type {
  DailyReport,
  DashboardSummary,
  FinanceDay,
  FinanceSummary,
  FinanceTotals,
  NotDeliveredReason,
  PaymentMethod,
  Settings,
  WastageDay,
  WastageReport,
} from '../../types/api.js';

/** Validate a [from, to] IST date window (defaults: last 30 days to today) */
export function window(now: Date, from?: string, to?: string, maxDays = 366) {
  const t = to ?? istDate(now);
  const f = from ?? addDays(t, -29);
  if (!ISO_DATE.test(f) || !ISO_DATE.test(t)) throw badRequest('from and to must be YYYY-MM-DD');
  if (t < f) throw badRequest('to must be on or after from');
  if (daysBetween(f, t) + 1 > maxDays) throw badRequest(`Range can be at most ${maxDays} days`);
  return { from: f, to: t };
}

const dayStart = (d: string) => istInstant(d, '00:00');
const istDay = (d: Date) => istDate(d);

async function ordersIn(ctx: Ctx, from: string, to: string) {
  return loadOrders(ctx.db, and(gte(orders.date, from), lte(orders.date, to)));
}

function tally(list: OrderWithItems[], now: Date, s: Settings) {
  let revenue = 0;
  let delivered = 0;
  let notDelivered = 0;
  let onTime = 0;
  for (const o of list) {
    const st = effectiveState(o, now, s);
    if (st.status === 'delivered') {
      delivered++;
      revenue += o.amount;
      if (o.markedAt && o.markedAt <= lockoutInstant(o.date, s.riderLockoutTime)) onTime++;
    } else if (st.status === 'not_delivered') notDelivered++;
  }
  return { revenue, delivered, notDelivered, onTime, planned: list.length };
}

/** Ledger sums per IST day for some entry types */
async function ledgerByDay(ctx: Ctx, from: string, to: string, types: string[], createdBy?: string) {
  const rows = await ctx.db
    .select({ amount: walletEntries.amount, createdAt: walletEntries.createdAt, type: walletEntries.type })
    .from(walletEntries)
    .where(
      and(
        inArray(walletEntries.type, types),
        gte(walletEntries.createdAt, dayStart(from)),
        lt(walletEntries.createdAt, dayStart(addDays(to, 1))),
        createdBy ? eq(walletEntries.createdBy, createdBy) : undefined,
      ),
    );
  const m = new Map<string, number>();
  for (const r of rows) m.set(istDay(r.createdAt), (m.get(istDay(r.createdAt)) ?? 0) + r.amount);
  return { byDay: m, rows };
}

export async function dailyReports(ctx: Ctx, fromQ?: string, toQ?: string): Promise<DailyReport[]> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const today = istDate(now);
  const { from, to } = window(now, fromQ, toQ);
  const last = to > today ? today : to;
  if (last < from) return [];
  const settings = await getSettings(ctx.db);
  const list = await ordersIn(ctx, from, last);
  const world = await loadWorld(ctx.db, from, last);
  const discounts = (await ledgerByDay(ctx, from, last, ['offer', 'reward'])).byDay;
  return dateRange(from, last).map((d) => {
    const t = tally(list.filter((o) => o.date === d), now, settings);
    const skipped = projectDate(world, d).reduce((s, p) => s + p.held.length, 0);
    return {
      date: d,
      revenue: t.revenue,
      ordersPlanned: t.planned,
      delivered: t.delivered,
      notDelivered: t.notDelivered,
      skipped,
      notDeliveredRate: t.planned ? t.notDelivered / t.planned : 0,
      discountsGiven: discounts.get(d) ?? 0,
    };
  });
}

export async function dashboard(ctx: Ctx): Promise<DashboardSummary> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const today = istDate(now);
  const settings = await getSettings(ctx.db);
  const t = tally(await ordersIn(ctx, today, today), now, settings);
  const sheet = await tomorrowSheet(ctx);
  const cust = await customerViews(ctx);
  const [{ open }] = await ctx.db.select({ open: sql<number>`count(*)::int` }).from(complaints).where(eq(complaints.status, 'open'));
  return {
    today,
    onTimeDeliveryRate: t.planned ? t.onTime / t.planned : 0,
    todayDelivered: t.delivered,
    todayPlanned: t.planned,
    todayRevenue: t.revenue,
    activeSubscribers: cust.filter((c) => c.subscriptions.some((s) => s.status === 'active')).length,
    lowBalanceCustomers: cust.filter((c) => isLowBalance(c, settings)).length,
    openComplaints: open,
    tomorrowOrders: sheet.totalOrders,
    cutoffAt: sheet.cutoffAt,
    demandLocked: sheet.locked,
  };
}

// ---------- Finance ----------

async function financeWindow(ctx: Ctx, from: string, to: string, settings: Settings) {
  const now = ctx.clock.now();
  const list = await ordersIn(ctx, from, to);
  const pays = await ctx.db
    .select()
    .from(payments)
    .where(and(eq(payments.status, 'captured'), gte(payments.createdAt, dayStart(from)), lt(payments.createdAt, dayStart(addDays(to, 1)))));
  const refunds = (await ledgerByDay(ctx, from, to, ['refund'])).byDay;
  const discounts = (await ledgerByDay(ctx, from, to, ['offer', 'reward'])).byDay;
  const daily: FinanceDay[] = dateRange(from, to).map((d) => {
    const t = tally(list.filter((o) => o.date === d), now, settings);
    return {
      date: d,
      turnover: t.revenue,
      collections: pays.filter((p) => istDay(p.createdAt) === d).reduce((s, p) => s + p.amount, 0),
      refunds: refunds.get(d) ?? 0,
      discounts: discounts.get(d) ?? 0,
    };
  });
  const sum = (k: keyof Omit<FinanceDay, 'date'>) => daily.reduce((s, x) => s + x[k], 0);
  const turnover = sum('turnover');
  const totals: FinanceTotals = {
    turnover,
    collections: sum('collections'),
    refunds: sum('refunds'),
    discounts: sum('discounts'),
    netRevenue: turnover - sum('refunds') - sum('discounts'),
    deliveredOrders: tally(list, now, settings).delivered,
  };
  return { totals, daily, list };
}

export async function financeSummary(ctx: Ctx, fromQ?: string, toQ?: string): Promise<FinanceSummary> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const { from, to } = window(now, fromQ, toQ);
  const settings = await getSettings(ctx.db);
  const len = daysBetween(from, to) + 1;
  const cur = await financeWindow(ctx, from, to, settings);
  const prev = await financeWindow(ctx, addDays(from, -len), addDays(from, -1), settings);
  const cust = await customerViews(ctx);

  const byProductMap = new Map<string, { units: number; turnover: number }>();
  for (const o of cur.list) {
    if (effectiveState(o, now, settings).status !== 'delivered') continue;
    for (const i of o.items) {
      const e = byProductMap.get(i.productId) ?? { units: 0, turnover: 0 };
      e.units += i.qty;
      e.turnover += i.qty * i.unitPrice;
      byProductMap.set(i.productId, e);
    }
  }
  const prodRows = await ctx.db.select().from(products);
  const byProduct = [...byProductMap.entries()]
    .map(([productId, v]) => {
      const p = prodRows.find((x) => x.id === productId);
      return { productId, productName: p?.name ?? '', unit: p?.unit ?? '', units: v.units, turnover: v.turnover };
    })
    .sort((a, b) => b.turnover - a.turnover);

  const allPays = await ctx.db
    .select()
    .from(payments)
    .where(and(gte(payments.createdAt, dayStart(from)), lt(payments.createdAt, dayStart(addDays(to, 1)))));
  const byMethod = (['upi', 'card', 'netbanking'] as PaymentMethod[]).map((m) => {
    const ok = allPays.filter((p) => p.method === m && p.status === 'captured');
    return { method: m, amount: ok.reduce((s, p) => s + p.amount, 0), count: ok.length };
  });
  const manual = (await ledgerByDay(ctx, from, to, ['credit', 'debit'], 'admin')).rows;

  return {
    from,
    to,
    current: cur.totals,
    previous: prev.totals,
    walletFloat: cust.reduce((s, c) => s + c.walletBalance, 0),
    // Same definition as the admin mock: a month of subscription value at risk per low-balance customer
    lowBalanceExposure: cust.filter((c) => isLowBalance(c, settings)).reduce((s, c) => s + c.dailySubscriptionCost * 30, 0),
    avgOrderValue: cur.totals.deliveredOrders ? Math.round(cur.totals.turnover / cur.totals.deliveredOrders) : 0,
    manualCredits: manual.filter((w) => w.type === 'credit').reduce((s, w) => s + w.amount, 0),
    manualDebits: -manual.filter((w) => w.type === 'debit').reduce((s, w) => s + w.amount, 0),
    failedPayments: allPays.filter((p) => p.status === 'failed').length,
    daily: cur.daily,
    byProduct,
    byMethod,
  };
}

// ---------- Wastage ----------

/** Milk spoils if it comes back; packaged curd, paneer, ghee and butter go back to stock */
const RECOVERABLE = new Set(['curd', 'paneer', 'ghee', 'butter', 'other']);

export async function wastageReport(ctx: Ctx, fromQ?: string, toQ?: string): Promise<WastageReport> {
  await ensureLocks(ctx);
  const now = ctx.clock.now();
  const { from, to } = window(now, fromQ, toQ);
  const settings = await getSettings(ctx.db);
  const list = await ordersIn(ctx, from, to);
  const prodRows = await ctx.db.select().from(products);
  const cat = new Map(prodRows.map((p) => [p.id, p.category]));
  const byProduct = new Map<string, { packed: number; wasted: number }>();
  const byReason = new Map<NotDeliveredReason, number>();
  const days: WastageDay[] = dateRange(from, to).map((d) => {
    const day: WastageDay = { date: d, packedUnits: 0, deliveredUnits: 0, returnedUnits: 0, recoveredUnits: 0, wastedUnits: 0, wastedValue: 0 };
    for (const o of list.filter((x) => x.date === d)) {
      const st = effectiveState(o, now, settings);
      for (const i of o.items) {
        const bp = byProduct.get(i.productId) ?? { packed: 0, wasted: 0 };
        day.packedUnits += i.qty;
        bp.packed += i.qty;
        if (st.status === 'delivered') day.deliveredUnits += i.qty;
        if (st.status === 'not_delivered') {
          day.returnedUnits += i.qty;
          if (st.reason) byReason.set(st.reason, (byReason.get(st.reason) ?? 0) + i.qty);
          if (RECOVERABLE.has(cat.get(i.productId) ?? 'milk')) day.recoveredUnits += i.qty;
          else {
            day.wastedUnits += i.qty;
            day.wastedValue += i.qty * i.unitPrice;
            bp.wasted += i.qty;
          }
        }
        byProduct.set(i.productId, bp);
      }
    }
    return day;
  });
  const packed = days.reduce((s, d) => s + d.packedUnits, 0);
  const wasted = days.reduce((s, d) => s + d.wastedUnits, 0);
  return {
    from,
    to,
    days,
    byProduct: [...byProduct.entries()]
      .map(([productId, v]) => {
        const p = prodRows.find((x) => x.id === productId);
        return { productId, productName: p?.name ?? '', unit: p?.unit ?? '', packed: v.packed, wasted: v.wasted, wasteRate: v.packed ? v.wasted / v.packed : 0 };
      })
      .sort((a, b) => b.wasted - a.wasted || b.packed - a.packed),
    byReason: [...byReason.entries()].map(([reason, units]) => ({ reason, units })).sort((a, b) => b.units - a.units),
    totals: { packed, wasted, wastedValue: days.reduce((s, d) => s + d.wastedValue, 0), wasteRate: packed ? wasted / packed : 0 },
  };
}
