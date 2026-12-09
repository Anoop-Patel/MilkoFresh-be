/**
 * Streaks, levels, milestone rewards, referrals and scratch cards.
 * Every credit goes through the wallet ledger with a deterministic idempotency key, and grants
 * have unique indexes, so nothing is ever granted twice.
 */
import { z } from 'zod';
import type { MilestoneDoc, Models, ReferralDoc, RewardGrantDoc, ScratchCardDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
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

export async function streaksFor(db: Models, customerIds: string[], now: Date, settings: Settings): Promise<Map<string, number>> {
  const out = new Map<string, number>(customerIds.map((id) => [id, 0]));
  if (!customerIds.length) return out;
  const today = istDate(now);
  const rows = await db.Order.find(
    { customerId: { $in: customerIds }, date: { $gte: addDays(today, -400), $lte: today } },
    { customerId: 1, date: 1, status: 1, reason: 1, markedAt: 1 },
  ).lean();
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
export async function tenuresFor(db: Models, customerIds: string[], today: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!customerIds.length) return out;
  const rows = await db.Subscription.find({ customerId: { $in: customerIds }, status: 'active', startDate: { $lte: today } }, { customerId: 1, startDate: 1 }).lean();
  const earliest = new Map<string, string>();
  for (const r of rows) if (!earliest.has(r.customerId) || r.startDate < earliest.get(r.customerId)!) earliest.set(r.customerId, r.startDate);
  for (const [id, start] of earliest) out.set(id, Math.max(0, daysBetween(start, today)));
  return out;
}

// ---------- Milestones ----------

type MilestoneRow = MilestoneDoc;
export const toMilestone = (m: MilestoneRow): Milestone => ({
  id: m._id,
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

async function validateMilestone(db: Models, m: z.infer<typeof milestoneSchema>, selfId?: string) {
  if (m.rewardKind === 'wallet_credit' && !(m.rewardAmount > 0)) throw badRequest('Wallet credit must be more than 0');
  if (m.rewardKind === 'free_addon') {
    if (!m.rewardProductId || !m.rewardQty) throw badRequest('Free add-on needs a product and a quantity');
    const p = await db.Product.findById(m.rewardProductId).lean();
    if (!p) throw badRequest('Reward product not found');
  }
  const same = await db.Milestone.find({ streakDays: m.streakDays }, { _id: 1 }).lean();
  if (same.some((x) => x._id !== selfId)) throw badRequest(`A milestone for ${m.streakDays} days already exists`);
}

export async function listMilestones(db: Models): Promise<Milestone[]> {
  return (await db.Milestone.find().sort({ streakDays: 1 }).lean()).map(toMilestone);
}

export async function createMilestone(ctx: Ctx, body: unknown, actor: Actor): Promise<Milestone> {
  const b = parse(milestoneSchema, body);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await validateMilestone(tx, b);
    const row = (await tx.Milestone.create({ _id: newId(), ...b, rewardProductId: b.rewardProductId ?? null, rewardQty: b.rewardQty ?? null })).toObject();
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'milestone.create',
      entity: { type: 'milestone', id: row._id, label: row.badge },
      summary: `Created milestone ${row.badge} at ${row.streakDays} days`,
    });
    return toMilestone(row);
  });
}

export async function updateMilestone(ctx: Ctx, id: string, body: unknown, actor: Actor): Promise<Milestone> {
  const patch = parse(milestoneSchema.partial(), body ?? {});
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const cur = await tx.Milestone.findById(id).lean();
    if (!cur) throw notFound('Milestone');
    const before = toMilestone(cur);
    const next = { ...before, ...patch };
    await validateMilestone(tx, next as z.infer<typeof milestoneSchema>, id);
    const row = (await tx.Milestone.findOneAndUpdate(
      { _id: id },
      { $set: { ...patch, rewardProductId: next.rewardProductId ?? null, rewardQty: next.rewardQty ?? null } },
      { returnDocument: 'after' },
    ).lean())!;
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

type GrantRow = RewardGrantDoc;
function toGrant(g: GrantRow, customerName: string): RewardGrant {
  return {
    id: g._id,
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

export async function listRewards(db: Models, q: { from?: string; to?: string; customerId?: string }): Promise<RewardGrant[]> {
  const filter: Record<string, unknown> = {};
  if (q.customerId) filter.customerId = q.customerId;
  if (q.from || q.to)
    filter.grantedAt = {
      ...(q.from ? { $gte: istInstant(q.from, '00:00') } : {}),
      ...(q.to ? { $lt: istInstant(addDays(q.to, 1), '00:00') } : {}),
    };
  const rows = await db.RewardGrant.find(filter).sort({ grantedAt: -1 }).lean();
  const names = await customerNames(db, rows.map((r) => r.customerId));
  return rows.map((r) => toGrant(r, names.get(r.customerId) ?? ''));
}

async function customerNames(db: Models, ids: string[]) {
  const rows = ids.length ? await db.Customer.find({ _id: { $in: [...new Set(ids)] } }, { name: 1 }).lean() : [];
  return new Map(rows.map((r) => [r._id, r.name]));
}

/** First delivery date not yet locked, read-only (safe inside withTx) */
async function nextOpenDateTx(db: Models, now: Date) {
  let d = addDays(istDate(now), 1);
  while (await db.DemandLock.exists({ _id: d })) d = addDays(d, 1);
  return d;
}

/**
 * Grant every active milestone the customer's streak has reached and that was not granted before.
 * The (customer, milestone) unique index and the ledger key make this safe to call repeatedly.
 */
export async function grantMilestones(db: Models, now: Date, customerId: string): Promise<RewardGrant[]> {
  const settings = await getSettings(db);
  const streak = (await streaksFor(db, [customerId], now, settings)).get(customerId) ?? 0;
  if (!streak) return [];
  const reached = await db.Milestone.find({ isActive: true, streakDays: { $lte: streak } }).lean();
  const cust = await db.Customer.findById(customerId, { name: 1 }).lean();
  const granted: RewardGrant[] = [];
  for (const m of reached) {
    // Unique (customerId, milestoneId): checked first, and the index stops a racing second grant
    if (await db.RewardGrant.exists({ customerId, milestoneId: m._id })) continue;
    let value = m.rewardAmount;
    let productName: string | null = null;
    const product = m.rewardKind === 'free_addon' && m.rewardProductId ? await db.Product.findById(m.rewardProductId).lean() : null;
    if (m.rewardKind === 'free_addon') {
      if (!product) continue;
      value = product.price * (m.rewardQty ?? 1);
      productName = `${product.name} ${product.unit}`;
    }
    const g = (
      await db.RewardGrant.create({ _id: newId(), customerId, milestoneId: m._id, badge: m.badge, streakDays: m.streakDays, rewardKind: m.rewardKind, value, productName, grantedAt: now })
    ).toObject();
    if (m.rewardKind === 'wallet_credit') {
      await postEntry(db, {
        customerId,
        type: 'reward',
        amount: m.rewardAmount,
        description: `Milestone reward: ${m.badge} (${m.streakDays} day streak)`,
        createdBy: 'system',
        idempotencyKey: `milestone:${m._id}:${customerId}`,
        at: now,
      });
    } else if (product) {
      await db.AddOn.create({ _id: newId(), customerId, productId: product._id, qty: m.rewardQty ?? 1, date: await nextOpenDateTx(db, now), unitPrice: 0, source: 'reward', createdAt: now });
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
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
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

type ReferralRow = ReferralDoc;

export async function listReferrals(db: Models, status?: ReferralStatus, customerId?: string): Promise<Referral[]> {
  const filter: Record<string, unknown> = {};
  if (status) filter.status = status;
  if (customerId) filter.referrerId = customerId;
  const rows = await db.Referral.find(filter).sort({ createdAt: -1 }).lean();
  const names = await customerNames(db, rows.flatMap((r) => [r.referrerId, r.refereeId]));
  const name = (id: string) => names.get(id) ?? '';
  return rows.map((r: ReferralRow) => ({
    id: r._id,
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
export async function createReferral(db: Models, now: Date, refereeId: string, code: string) {
  const referrer = await db.Customer.findOne({ referralCode: code.trim().toUpperCase() }).lean();
  if (!referrer) throw badRequest('Referral code not found', 'invalid_referral_code');
  if (referrer._id === refereeId) throw badRequest('You cannot use your own referral code', 'invalid_referral_code');
  if (await db.Referral.exists({ refereeId })) return; // one referral per referee (unique index)
  const referee = await db.Customer.findById(refereeId).lean();
  let blockReason: string | null = null;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (referee?.deviceId && referee.deviceId === referrer.deviceId) blockReason = 'Same device as the referrer';
  else if (referee?.address && norm(referee.address) === norm(referrer.address)) blockReason = 'Same address as the referrer';
  await db.Referral.create({ _id: newId(), code: referrer.referralCode, referrerId: referrer._id, refereeId, status: blockReason ? 'blocked' : 'pending', blockReason, createdAt: now });
}

/** Credit both sides once the referee's first paid delivery happened. Call inside withTx. */
export async function creditReferralIfDue(db: Models, now: Date, refereeId: string) {
  const ref = await db.Referral.findOne({ refereeId, status: 'pending' }).lean();
  if (!ref) return;
  const growth = await getGrowthSettings(db);
  if (!growth.referral.enabled) return;
  const n = await db.Referral.countDocuments({ referrerId: ref.referrerId, status: 'credited' });
  if (n >= growth.referral.maxPerReferrer) {
    await db.Referral.updateOne({ _id: ref._id }, { $set: { status: 'blocked', blockReason: 'Referrer reached the referral limit' } });
    return;
  }
  const referee = await db.Customer.findById(refereeId, { name: 1 }).lean();
  if (growth.referral.referrerCredit > 0)
    await postEntry(db, {
      customerId: ref.referrerId,
      type: 'reward',
      amount: growth.referral.referrerCredit,
      description: `Referral reward: ${referee?.name ?? 'a friend'} got their first delivery`,
      createdBy: 'system',
      idempotencyKey: `referral:${ref._id}:referrer`,
      at: now,
    });
  if (growth.referral.refereeCredit > 0)
    await postEntry(db, {
      customerId: refereeId,
      type: 'reward',
      amount: growth.referral.refereeCredit,
      description: 'Welcome reward for joining with a referral code',
      createdBy: 'system',
      idempotencyKey: `referral:${ref._id}:referee`,
      at: now,
    });
  await db.Referral.updateOne({ _id: ref._id }, { $set: { status: 'credited', creditedAt: now } });
}

// ---------- Scratch cards ----------

type CardRow = ScratchCardDoc;
const toCard = (c: CardRow, customerName: string): ScratchCard => ({
  id: c._id,
  customerId: c.customerId,
  customerName,
  paymentId: c.paymentId,
  prize: c.prize,
  amount: c.amount,
  scratched: c.scratched,
  createdAt: toIstIso(c.createdAt),
});

export async function listScratchCards(db: Models, customerId?: string): Promise<ScratchCard[]> {
  const rows = await db.ScratchCard.find(customerId ? { customerId } : {}).sort({ createdAt: -1 }).lean();
  const names = await customerNames(db, rows.map((r) => r.customerId));
  return rows.map((r) => toCard(r, names.get(r.customerId) ?? ''));
}

/** Issue a card for a captured recharge if enabled, within the monthly budget. One card per payment. */
export async function maybeIssueScratchCard(db: Models, now: Date, random: () => number, customerId: string, paymentId: string, amount: number) {
  const g = await getGrowthSettings(db);
  const sc = g.scratchCard;
  if (!sc.enabled || amount < sc.minRecharge || !sc.prizes.length) return;
  if (await db.ScratchCard.exists({ paymentId })) return;
  const monthStart = istInstant(`${istDate(now).slice(0, 7)}-01`, '00:00');
  const spent = (await db.ScratchCard.find({ createdAt: { $gte: monthStart } }, { amount: 1 }).lean()).reduce((s, c) => s + c.amount, 0);
  const affordable = sc.prizes.filter((p) => p.amount === 0 || spent + p.amount <= sc.monthlyBudget);
  if (!affordable.length) return;
  const total = affordable.reduce((s, p) => s + p.weight, 0);
  let r = random() * total;
  const prize = affordable.find((p) => (r -= p.weight) < 0) ?? affordable[affordable.length - 1];
  await db.ScratchCard.create({ _id: newId(), customerId, paymentId, prize: prize.label, amount: prize.amount, createdAt: now });
}

/** Scratch a card: credits its amount once (conditional flip of `scratched`, ledger key scratch:<id>) */
export async function scratchCard(ctx: Ctx, customerId: string, cardId: string): Promise<ScratchCard> {
  return withTx(ctx.mongo, async () => {
    const db = ctx.db;
    const card = await db.ScratchCard.findOne({ _id: cardId, customerId }).lean();
    if (!card) throw notFound('Scratch card');
    const now = ctx.clock.now();
    const flipped = await db.ScratchCard.updateOne({ _id: card._id, scratched: false }, { $set: { scratched: true, scratchedAt: now } });
    if (flipped.modifiedCount && card.amount > 0)
      await postEntry(db, {
        customerId,
        type: 'reward',
        amount: card.amount,
        description: `Scratch card: ${card.prize}`,
        createdBy: 'system',
        idempotencyKey: `scratch:${card._id}`,
        at: now,
      });
    const cust = await db.Customer.findById(customerId, { name: 1 }).lean();
    return toCard({ ...card, scratched: true }, cust?.name ?? '');
  });
}
