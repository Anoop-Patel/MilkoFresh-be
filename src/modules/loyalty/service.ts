/**
 * Streaks, levels, milestone rewards, referrals and scratch cards.
 * Every credit goes through the wallet ledger with a deterministic idempotency key, and grants
 * have unique indexes, so nothing is ever granted twice.
 */
import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { addOns, customers, demandLocks, milestones, orders, products, referrals, rewardGrants, scratchCards, subscriptions } from '../../db/schema.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { addDays, daysBetween, istDate, istInstant, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { diff, writeAudit } from '../audit/service.js';
import { effectiveState } from '../orders/views.js';
import { getGrowthSettings, getSettings, saveGrowthSettings } from '../settings/store.js';
import { postEntry } from '../wallet/service.js';
import type { GrowthSettings, Milestone, Referral, ReferralStatus, RewardGrant, ScratchCard, Settings } from '../../types/api.js';

// ---------- Streak & level ----------

type StreakOrder = { date: string; status: string; reason: string | null; markedAt: Date | null };

/**
 * Consecutive successful delivery days, counted back from today.
 * Days without an order (skips, pauses, non-delivery days) do not break the streak; a stop the rider
 * missed at the lockout (missed_delivery_window) is the rider's fault and is neutral too.
 * Any other not-delivered day ends the streak. Today's pending stop is ignored.
 */
export function computeStreak(rows: StreakOrder[], now: Date, settings: Settings): number {
  const today = istDate(now);
  let streak = 0;
  for (const o of [...rows].sort((a, b) => b.date.localeCompare(a.date))) {
    if (o.date > today) continue;
    const st = effectiveState(o, now, settings);
    if (st.status === 'pending') continue;
    if (st.status === 'delivered') streak++;
    else if (st.reason === 'missed_delivery_window') continue;
    else break;
  }
  return streak;
}

export async function streaksFor(db: Db, customerIds: string[], now: Date, settings: Settings): Promise<Map<string, number>> {
  const out = new Map<string, number>(customerIds.map((id) => [id, 0]));
  if (!customerIds.length) return out;
  const today = istDate(now);
  const rows = await db
    .select({ customerId: orders.customerId, date: orders.date, status: orders.status, reason: orders.reason, markedAt: orders.markedAt })
    .from(orders)
    .where(and(inArray(orders.customerId, customerIds), gte(orders.date, addDays(today, -400)), lte(orders.date, today)));
  const by = new Map<string, StreakOrder[]>();
  for (const r of rows) by.set(r.customerId, [...(by.get(r.customerId) ?? []), r]);
  for (const [id, list] of by) out.set(id, computeStreak(list, now, settings));
  return out;
}

/** Highest level whose tenure and streak thresholds are both met */
export function levelFor(growth: GrowthSettings, tenureDays: number, streak: number): string | null {
  const sorted = [...growth.levels].sort((a, b) => b.minTenureDays - a.minTenureDays || b.minStreakDays - a.minStreakDays);
  return sorted.find((l) => tenureDays >= l.minTenureDays && streak >= l.minStreakDays)?.name ?? null;
}

/** Days since the earliest active plan started */
export async function tenuresFor(db: Db, customerIds: string[], today: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!customerIds.length) return out;
  const rows = await db
    .select({ customerId: subscriptions.customerId, start: sql<string>`min(${subscriptions.startDate})::text` })
    .from(subscriptions)
    .where(and(inArray(subscriptions.customerId, customerIds), eq(subscriptions.status, 'active'), lte(subscriptions.startDate, today)))
    .groupBy(subscriptions.customerId);
  for (const r of rows) out.set(r.customerId, Math.max(0, daysBetween(r.start, today)));
  return out;
}

// ---------- Milestones ----------

type MilestoneRow = typeof milestones.$inferSelect;
export const toMilestone = (m: MilestoneRow): Milestone => ({
  id: m.id,
  streakDays: m.streakDays,
  badge: m.badge,
  rewardKind: m.rewardKind as Milestone['rewardKind'],
  rewardAmount: m.rewardAmount,
  ...(m.rewardProductId ? { rewardProductId: m.rewardProductId } : {}),
  ...(m.rewardQty != null ? { rewardQty: m.rewardQty } : {}),
  isActive: m.isActive,
});

const milestoneSchema = z.object({
  streakDays: z.number().int().min(1, 'streakDays must be at least 1').max(3650),
  badge: z.string().trim().min(1, 'badge is required'),
  rewardKind: z.enum(['wallet_credit', 'free_addon']),
  rewardAmount: z.number().int().min(0),
  rewardProductId: z.string().optional(),
  rewardQty: z.number().int().min(1).optional(),
  isActive: z.boolean(),
});

async function validateMilestone(db: Db, m: z.infer<typeof milestoneSchema>, selfId?: string) {
  if (m.rewardKind === 'wallet_credit' && !(m.rewardAmount > 0)) throw badRequest('Wallet credit must be more than 0');
  if (m.rewardKind === 'free_addon') {
    if (!m.rewardProductId || !m.rewardQty) throw badRequest('Free add-on needs a product and a quantity');
    const [p] = await db.select().from(products).where(eq(products.id, m.rewardProductId));
    if (!p) throw badRequest('Reward product not found');
  }
  const same = await db.select({ id: milestones.id }).from(milestones).where(eq(milestones.streakDays, m.streakDays));
  if (same.some((x) => x.id !== selfId)) throw badRequest(`A milestone for ${m.streakDays} days already exists`);
}

export async function listMilestones(db: Db): Promise<Milestone[]> {
  return (await db.select().from(milestones).orderBy(asc(milestones.streakDays))).map(toMilestone);
}

export async function createMilestone(ctx: Ctx, body: unknown, actor: Actor): Promise<Milestone> {
  const b = parse(milestoneSchema, body);
  return ctx.db.transaction(async (tx) => {
    await validateMilestone(tx, b);
    const [row] = await tx
      .insert(milestones)
      .values({ id: newId(), ...b, rewardProductId: b.rewardProductId ?? null, rewardQty: b.rewardQty ?? null })
      .returning();
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'milestone.create',
      entity: { type: 'milestone', id: row.id, label: row.badge },
      summary: `Created milestone ${row.badge} at ${row.streakDays} days`,
    });
    return toMilestone(row);
  });
}

export async function updateMilestone(ctx: Ctx, id: string, body: unknown, actor: Actor): Promise<Milestone> {
  const patch = parse(milestoneSchema.partial(), body ?? {});
  return ctx.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(milestones).where(eq(milestones.id, id));
    if (!cur) throw notFound('Milestone');
    const before = toMilestone(cur);
    const next = { ...before, ...patch };
    await validateMilestone(tx, next as z.infer<typeof milestoneSchema>, id);
    const [row] = await tx
      .update(milestones)
      .set({ ...patch, rewardProductId: next.rewardProductId ?? null, rewardQty: next.rewardQty ?? null })
      .where(eq(milestones.id, id))
      .returning();
    const changes = diff(before as unknown as Record<string, unknown>, patch);
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'milestone.update',
      entity: { type: 'milestone', id, label: row.badge },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved milestone (no change)',
      changes,
    });
    return toMilestone(row);
  });
}

type GrantRow = typeof rewardGrants.$inferSelect;
function toGrant(g: GrantRow, customerName: string): RewardGrant {
  return {
    id: g.id,
    customerId: g.customerId,
    customerName,
    milestoneId: g.milestoneId,
    badge: g.badge,
    streakDays: g.streakDays,
    rewardKind: g.rewardKind as RewardGrant['rewardKind'],
    value: g.value,
    ...(g.productName ? { productName: g.productName } : {}),
    grantedAt: toIstIso(g.grantedAt),
  };
}

export async function listRewards(db: Db, q: { from?: string; to?: string; customerId?: string }): Promise<RewardGrant[]> {
  const where = [];
  if (q.customerId) where.push(eq(rewardGrants.customerId, q.customerId));
  if (q.from) where.push(gte(rewardGrants.grantedAt, istInstant(q.from, '00:00')));
  if (q.to) where.push(lt(rewardGrants.grantedAt, istInstant(addDays(q.to, 1), '00:00')));
  const rows = await db
    .select({ g: rewardGrants, name: customers.name })
    .from(rewardGrants)
    .innerJoin(customers, eq(customers.id, rewardGrants.customerId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(rewardGrants.grantedAt));
  return rows.map((r) => toGrant(r.g, r.name));
}

/** First delivery date not yet locked, read-only (safe inside a transaction) */
async function nextOpenDateTx(tx: Db, now: Date) {
  let d = addDays(istDate(now), 1);
  for (;;) {
    const [l] = await tx.select().from(demandLocks).where(eq(demandLocks.deliveryDate, d));
    if (!l) return d;
    d = addDays(d, 1);
  }
}

/**
 * Grant every active milestone the customer's streak has reached and that was not granted before.
 * The (customer, milestone) unique index and the ledger key make this safe to call repeatedly.
 */
export async function grantMilestones(tx: Db, now: Date, customerId: string): Promise<RewardGrant[]> {
  const settings = await getSettings(tx);
  const streak = (await streaksFor(tx, [customerId], now, settings)).get(customerId) ?? 0;
  if (!streak) return [];
  const reached = await tx
    .select()
    .from(milestones)
    .where(and(eq(milestones.isActive, true), lte(milestones.streakDays, streak)));
  const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId));
  const granted: RewardGrant[] = [];
  for (const m of reached) {
    let value = m.rewardAmount;
    let productName: string | null = null;
    let product: typeof products.$inferSelect | undefined;
    if (m.rewardKind === 'free_addon' && m.rewardProductId) {
      [product] = await tx.select().from(products).where(eq(products.id, m.rewardProductId));
      if (!product) continue;
      value = product.price * (m.rewardQty ?? 1);
      productName = `${product.name} ${product.unit}`;
    }
    const [g] = await tx
      .insert(rewardGrants)
      .values({ id: newId(), customerId, milestoneId: m.id, badge: m.badge, streakDays: m.streakDays, rewardKind: m.rewardKind, value, productName, grantedAt: now })
      .onConflictDoNothing()
      .returning();
    if (!g) continue; // already granted
    if (m.rewardKind === 'wallet_credit') {
      await postEntry(tx, {
        customerId,
        type: 'reward',
        amount: m.rewardAmount,
        description: `Milestone reward: ${m.badge} (${m.streakDays} day streak)`,
        createdBy: 'system',
        idempotencyKey: `milestone:${m.id}:${customerId}`,
        at: now,
      });
    } else if (product) {
      await tx.insert(addOns).values({
        id: newId(),
        customerId,
        productId: product.id,
        qty: m.rewardQty ?? 1,
        date: await nextOpenDateTx(tx, now),
        unitPrice: 0,
        source: 'reward',
        createdAt: now,
      });
    }
    granted.push(toGrant(g, cust?.name ?? ''));
  }
  return granted;
}

// ---------- Growth settings ----------

const growthSchema = z.object({
  referral: z.object({
    enabled: z.boolean(),
    referrerCredit: z.number().int().min(0),
    refereeCredit: z.number().int().min(0),
    maxPerReferrer: z.number().int().min(0),
  }),
  levels: z.array(
    z.object({
      id: z.string().optional(),
      name: z.string().trim().min(1, 'level name is required'),
      minTenureDays: z.number().int().min(0),
      minStreakDays: z.number().int().min(0),
      cashbackPct: z.number().min(0).max(100),
      perks: z.string(),
    }),
  ),
  scratchCard: z.object({
    enabled: z.boolean(),
    minRecharge: z.number().int().min(0),
    monthlyBudget: z.number().int().min(0),
    prizes: z.array(z.object({ label: z.string().trim().min(1), amount: z.number().int().min(0), weight: z.number().positive('weight must be more than 0') })),
  }),
});

export async function updateGrowthSettings(ctx: Ctx, body: unknown, actor: Actor): Promise<GrowthSettings> {
  const b = parse(growthSchema, body);
  const names = b.levels.map((l) => l.name.toLowerCase());
  if (new Set(names).size !== names.length) throw badRequest('Level names must be unique');
  if (b.scratchCard.enabled && !b.scratchCard.prizes.length) throw badRequest('Add at least one scratch card prize');
  const next: GrowthSettings = { ...b, levels: b.levels.map((l) => ({ ...l, id: l.id || newId() })) };
  return ctx.db.transaction(async (tx) => {
    const cur = await getGrowthSettings(tx);
    const now = ctx.clock.now();
    await saveGrowthSettings(tx, next, now);
    const changes = diff(cur as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>);
    await writeAudit(tx, now, actor, {
      action: 'growth.update',
      entity: { type: 'growth_settings', id: 'growth', label: 'Growth settings' },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved growth settings (no change)',
      changes,
    });
    return next;
  });
}

// ---------- Referrals ----------

type ReferralRow = typeof referrals.$inferSelect;

export async function listReferrals(db: Db, status?: ReferralStatus, customerId?: string): Promise<Referral[]> {
  const where = [];
  if (status) where.push(eq(referrals.status, status));
  if (customerId) where.push(eq(referrals.referrerId, customerId));
  const rows = await db.select().from(referrals).where(where.length ? and(...where) : undefined).orderBy(desc(referrals.createdAt));
  const ids = [...new Set(rows.flatMap((r) => [r.referrerId, r.refereeId]))];
  const names = ids.length ? await db.select({ id: customers.id, name: customers.name }).from(customers).where(inArray(customers.id, ids)) : [];
  const name = (id: string) => names.find((n) => n.id === id)?.name ?? '';
  return rows.map((r: ReferralRow) => ({
    id: r.id,
    code: r.code,
    referrerId: r.referrerId,
    referrerName: name(r.referrerId),
    refereeId: r.refereeId,
    refereeName: name(r.refereeId),
    status: r.status as ReferralStatus,
    ...(r.blockReason ? { blockReason: r.blockReason } : {}),
    createdAt: toIstIso(r.createdAt),
    ...(r.creditedAt ? { creditedAt: toIstIso(r.creditedAt) } : {}),
  }));
}

/** Record that a new customer signed up with a referral code. Blocks obvious self-referrals. */
export async function createReferral(tx: Db, now: Date, refereeId: string, code: string) {
  const [referrer] = await tx.select().from(customers).where(eq(customers.referralCode, code.trim().toUpperCase()));
  if (!referrer) throw badRequest('Referral code not found', 'invalid_referral_code');
  if (referrer.id === refereeId) throw badRequest('You cannot use your own referral code', 'invalid_referral_code');
  const [referee] = await tx.select().from(customers).where(eq(customers.id, refereeId));
  let blockReason: string | null = null;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (referee?.deviceId && referee.deviceId === referrer.deviceId) blockReason = 'Same device as the referrer';
  else if (referee?.address && norm(referee.address) === norm(referrer.address)) blockReason = 'Same address as the referrer';
  await tx
    .insert(referrals)
    .values({ id: newId(), code: referrer.referralCode, referrerId: referrer.id, refereeId, status: blockReason ? 'blocked' : 'pending', blockReason, createdAt: now })
    .onConflictDoNothing();
}

/** Credit both sides once the referee's first paid delivery happened */
export async function creditReferralIfDue(tx: Db, now: Date, refereeId: string) {
  const [ref] = await tx.select().from(referrals).where(and(eq(referrals.refereeId, refereeId), eq(referrals.status, 'pending')));
  if (!ref) return;
  const growth = await getGrowthSettings(tx);
  if (!growth.referral.enabled) return;
  const [{ n }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(referrals)
    .where(and(eq(referrals.referrerId, ref.referrerId), eq(referrals.status, 'credited')));
  if (n >= growth.referral.maxPerReferrer) {
    await tx.update(referrals).set({ status: 'blocked', blockReason: 'Referrer reached the referral limit' }).where(eq(referrals.id, ref.id));
    return;
  }
  const [referee] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, refereeId));
  if (growth.referral.referrerCredit > 0)
    await postEntry(tx, {
      customerId: ref.referrerId,
      type: 'reward',
      amount: growth.referral.referrerCredit,
      description: `Referral reward: ${referee?.name ?? 'a friend'} got their first delivery`,
      createdBy: 'system',
      idempotencyKey: `referral:${ref.id}:referrer`,
      at: now,
    });
  if (growth.referral.refereeCredit > 0)
    await postEntry(tx, {
      customerId: refereeId,
      type: 'reward',
      amount: growth.referral.refereeCredit,
      description: 'Welcome reward for joining with a referral code',
      createdBy: 'system',
      idempotencyKey: `referral:${ref.id}:referee`,
      at: now,
    });
  await tx.update(referrals).set({ status: 'credited', creditedAt: now }).where(eq(referrals.id, ref.id));
}

// ---------- Scratch cards ----------

type CardRow = typeof scratchCards.$inferSelect;
const toCard = (c: CardRow, customerName: string): ScratchCard => ({
  id: c.id,
  customerId: c.customerId,
  customerName,
  paymentId: c.paymentId,
  prize: c.prize,
  amount: c.amount,
  scratched: c.scratched,
  createdAt: toIstIso(c.createdAt),
});

export async function listScratchCards(db: Db, customerId?: string): Promise<ScratchCard[]> {
  const rows = await db
    .select({ c: scratchCards, name: customers.name })
    .from(scratchCards)
    .innerJoin(customers, eq(customers.id, scratchCards.customerId))
    .where(customerId ? eq(scratchCards.customerId, customerId) : undefined)
    .orderBy(desc(scratchCards.createdAt));
  return rows.map((r) => toCard(r.c, r.name));
}

/** Issue a card for a captured recharge if enabled, within the monthly budget. One card per payment. */
export async function maybeIssueScratchCard(tx: Db, now: Date, random: () => number, customerId: string, paymentId: string, amount: number) {
  const g = await getGrowthSettings(tx);
  const sc = g.scratchCard;
  if (!sc.enabled || amount < sc.minRecharge || !sc.prizes.length) return;
  const monthStart = istInstant(`${istDate(now).slice(0, 7)}-01`, '00:00');
  const [{ spent }] = await tx
    .select({ spent: sql<number>`coalesce(sum(${scratchCards.amount}), 0)::int` })
    .from(scratchCards)
    .where(gte(scratchCards.createdAt, monthStart));
  const affordable = sc.prizes.filter((p) => p.amount === 0 || spent + p.amount <= sc.monthlyBudget);
  if (!affordable.length) return;
  const total = affordable.reduce((s, p) => s + p.weight, 0);
  let r = random() * total;
  const prize = affordable.find((p) => (r -= p.weight) < 0) ?? affordable[affordable.length - 1];
  await tx
    .insert(scratchCards)
    .values({ id: newId(), customerId, paymentId, prize: prize.label, amount: prize.amount, createdAt: now })
    .onConflictDoNothing();
}

export async function scratchCard(ctx: Ctx, customerId: string, cardId: string): Promise<ScratchCard> {
  return ctx.db.transaction(async (tx) => {
    const [card] = await tx.select().from(scratchCards).where(and(eq(scratchCards.id, cardId), eq(scratchCards.customerId, customerId))).for('update');
    if (!card) throw notFound('Scratch card');
    const now = ctx.clock.now();
    if (!card.scratched) {
      if (card.amount > 0)
        await postEntry(tx, {
          customerId,
          type: 'reward',
          amount: card.amount,
          description: `Scratch card: ${card.prize}`,
          createdBy: 'system',
          idempotencyKey: `scratch:${card.id}`,
          at: now,
        });
      await tx.update(scratchCards).set({ scratched: true, scratchedAt: now }).where(eq(scratchCards.id, card.id));
    }
    const [name] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId));
    return toCard({ ...card, scratched: true }, name?.name ?? '');
  });
}
