import { z } from 'zod';
import type { Models, OfferDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { istDate, ISO_DATE, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { diff, writeAudit } from '../audit/service.js';
import { assertEligible } from '../subscriptions/service.js';
import type { Offer, OfferStats } from '../../types/api.js';

type Row = OfferDoc;
export const toOffer = (o: Row): Offer => ({
  id: o._id,
  code: o.code,
  title: o.title,
  description: o.description,
  type: o.type as Offer['type'],
  value: o.value,
  ...(o.minRecharge != null ? { minRecharge: o.minRecharge } : {}),
  ...(o.trialDays != null ? { trialDays: o.trialDays } : {}),
  ...(o.maxDiscount != null ? { maxDiscount: o.maxDiscount } : {}),
  eligibility: o.eligibility as Offer['eligibility'],
  startDate: o.startDate,
  endDate: o.endDate,
  usageLimitPerCustomer: o.usageLimitPerCustomer,
  isActive: o.isActive,
  createdAt: toIstIso(o.createdAt),
});

const inputSchema = z.object({
  code: z.string().trim().min(2, 'Code is required').max(32).regex(/^[A-Za-z0-9_-]+$/, 'Code can only have letters, digits, - and _'),
  title: z.string().trim().min(1, 'Title is required'),
  description: z.string().default(''),
  type: z.enum(['trial_price', 'recharge_bonus', 'free_days', 'percent_off_recharge']),
  value: z.number().int().min(0),
  minRecharge: z.number().int().min(0).optional(),
  trialDays: z.number().int().min(1).optional(),
  maxDiscount: z.number().int().min(0).optional(),
  eligibility: z.enum(['new_customers', 'all_customers', 'existing_customers']),
  startDate: z.string().regex(ISO_DATE, 'startDate must be YYYY-MM-DD'),
  endDate: z.string().regex(ISO_DATE, 'endDate must be YYYY-MM-DD'),
  usageLimitPerCustomer: z.number().int(),
  isActive: z.boolean(),
});
type OfferInput = z.infer<typeof inputSchema>;

/** Same rules as the admin mock, plus per-type requirements */
function validateOffer(b: Partial<OfferInput>) {
  if (b.startDate && b.endDate && b.endDate < b.startDate) throw badRequest('End date must be on or after the start date');
  if (b.usageLimitPerCustomer !== undefined && b.usageLimitPerCustomer < 1) throw badRequest('Usage limit must be at least 1');
  if (b.type === 'percent_off_recharge' && b.value !== undefined && (b.value < 1 || b.value > 100)) throw badRequest('Percent must be 1 to 100');
  if (b.type === 'trial_price' && !b.trialDays) throw badRequest('Trial offers need trialDays');
  if ((b.type === 'recharge_bonus' || b.type === 'free_days') && b.value !== undefined && b.value < 1) throw badRequest('Value must be more than 0');
}

export async function listOffers(ctx: Ctx): Promise<Offer[]> {
  return (await ctx.db.Offer.find().sort({ createdAt: 1 }).lean()).map(toOffer);
}

export async function createOffer(ctx: Ctx, body: unknown, actor: Actor): Promise<Offer> {
  const b = parse(inputSchema, body);
  validateOffer(b);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const code = b.code.toUpperCase();
    if (await tx.Offer.exists({ code })) throw badRequest('Offer code already exists');
    const now = ctx.clock.now();
    const row = (await tx.Offer.create({ _id: newId(), minRecharge: null, trialDays: null, maxDiscount: null, ...b, code, createdAt: now })).toObject();
    await writeAudit(tx, now, actor, { action: 'offer.create', entity: { type: 'offer', id: row._id, label: row.code }, summary: `Created offer ${row.code}` });
    return toOffer(row);
  });
}

export async function updateOffer(ctx: Ctx, id: string, body: unknown, actor: Actor): Promise<Offer> {
  const patch = parse(inputSchema.partial(), body ?? {});
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const cur = await tx.Offer.findById(id).lean();
    if (!cur) throw notFound('Offer');
    const before = toOffer(cur);
    validateOffer({ ...before, ...patch } as OfferInput);
    if (patch.code) {
      patch.code = patch.code.toUpperCase();
      if (await tx.Offer.exists({ code: patch.code, _id: { $ne: id } })) throw badRequest('Offer code already exists');
    }
    const row = Object.keys(patch).length ? (await tx.Offer.findOneAndUpdate({ _id: id }, { $set: patch }, { returnDocument: 'after' }).lean())! : cur;
    const changes = diff(before as unknown as Record<string, unknown>, patch);
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'offer.update',
      entity: { type: 'offer', id, label: row.code },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved offer (no change)',
      changes,
    });
    return toOffer(row);
  });
}

export async function offerStats(ctx: Ctx): Promise<OfferStats[]> {
  const list = await ctx.db.Offer.find({}, { _id: 1 }).sort({ createdAt: 1 }).lean();
  const red = await ctx.db.OfferRedemption.find({}, { offerId: 1, customerId: 1, discount: 1 }).lean();
  return list.map((o) => {
    const r = red.filter((x) => x.offerId === o._id);
    return { offerId: o._id, customersUsed: new Set(r.map((x) => x.customerId)).size, totalRedemptions: r.length, totalDiscount: r.reduce((s, x) => s + x.discount, 0) };
  });
}

/** Offers a customer can see in the app today */
export async function activeOffers(ctx: Ctx): Promise<Offer[]> {
  const today = istDate(ctx.clock.now());
  const rows = await ctx.db.Offer.find({ isActive: true }).sort({ createdAt: 1 }).lean();
  return rows.filter((o) => o.startDate <= today && o.endDate >= today).map(toOffer);
}

/**
 * Server-side recharge offer maths. recharge_bonus: flat bonus at or above minRecharge.
 * percent_off_recharge: value% of the recharge as extra credit, capped at maxDiscount.
 */
export async function rechargeBonus(tx: Models, now: Date, customerId: string, code: string, amount: number) {
  const today = istDate(now);
  const o = await tx.Offer.findOne({ code: code.trim().toUpperCase() }).lean();
  if (!o || !o.isActive || today < o.startDate || today > o.endDate) throw badRequest('Offer is not active', 'invalid_offer');
  if (o.type !== 'recharge_bonus' && o.type !== 'percent_off_recharge') throw badRequest('This offer does not apply to recharges', 'invalid_offer');
  if (o.minRecharge && amount < o.minRecharge) throw badRequest(`Recharge at least ₹${o.minRecharge / 100} to use ${o.code}`, 'offer_min_recharge');
  await assertEligible(tx, o, customerId);
  let bonus = o.type === 'recharge_bonus' ? o.value : Math.floor((amount * o.value) / 100);
  if (o.maxDiscount != null) bonus = Math.min(bonus, o.maxDiscount);
  return { offer: o, bonus };
}

export async function redemptionsFor(db: Models, offerId: string, customerId: string) {
  return db.OfferRedemption.countDocuments({ offerId, customerId });
}
