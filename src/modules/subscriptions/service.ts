/**
 * Subscription changes for customers (consumer app) and support (admin, on a customer's behalf).
 *
 * Cutoff rule: a change can only affect delivery dates that are not locked yet. Before the cutoff
 * (default 20:00 IST) that is tomorrow; after it, the day after tomorrow. Locked dates already have
 * their orders generated, so a change written now can never leak into a packed order.
 */
import { z } from 'zod';
import type { FrequencyJson, Models, OfferDoc, SubscriptionDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
import type { Actor, Ctx } from '../../context.js';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js';
import { claimKey, completeKey, releaseKey } from '../../lib/idempotency.js';
import { newId } from '../../lib/ids.js';
import { addDays, cutoffInstant, dateRange, istDate, ISO_DATE } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { writeAudit } from '../audit/service.js';
import { firstOpenDate } from '../orders/locks.js';
import { frequencyMatches, inPause, type SubRow } from '../orders/projection.js';
import { getSettings } from '../settings/store.js';
import type { Subscription, SubscriptionStatus, SupportActionResult } from '../../types/api.js';

export const frequencySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('daily') }),
  z.object({ type: z.literal('alternate') }),
  z.object({
    type: z.literal('weekdays'),
    days: z
      .array(z.number().int().min(0).max(6))
      .min(1, 'Pick at least one weekday')
      .transform((d) => [...new Set(d)].sort()),
  }),
]);
const isoDate = z.string().regex(ISO_DATE, 'must be YYYY-MM-DD');
const qty = z.number().int().min(1, 'Quantity must be at least 1').max(20, 'Quantity must be 20 or less');

export function toSubscription(s: SubRow, p: { name: string; unit: string }, today: string): Subscription {
  const pauseActive = !!s.pauseFrom && !!s.pauseTo && s.pauseTo >= today;
  const status: SubscriptionStatus = s.status === 'cancelled' ? 'cancelled' : pauseActive ? 'paused' : 'active';
  return {
    id: s._id,
    customerId: s.customerId,
    productId: s.productId,
    productName: p.name,
    unit: p.unit,
    quantity: s.quantity,
    frequency: s.frequency,
    startDate: s.startDate,
    status,
    ...(pauseActive ? { pause: { from: s.pauseFrom!, to: s.pauseTo! } } : {}),
  };
}

async function loadSub(db: Models, customerId: string, subId: string) {
  const s = await db.Subscription.findOne({ _id: subId, customerId }).lean();
  if (!s) throw notFound('Subscription');
  const p = await db.Product.findById(s.productId).lean();
  if (!p) throw notFound('Product');
  return { s, p };
}

async function setSub(db: Models, id: string, set: Partial<SubscriptionDoc>) {
  return (await db.Subscription.findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: 'after' }).lean())!;
}

/**
 * Re-check inside the write transaction that the date's cutoff has not passed meanwhile,
 * so a change racing the cutoff can never slip into a date that is being locked.
 */
async function assertStillOpen(ctx: Ctx, tx: Models, date: string) {
  const s = await getSettings(tx);
  if (ctx.clock.now() >= cutoffInstant(date, s.orderCutoffTime))
    throw conflict(`The cutoff for ${date} just passed, please try again`, 'after_cutoff');
}

function tooLate(date: string, open: string) {
  return new AppError(409, 'after_cutoff', `Orders for ${date} are locked (cutoff passed). Changes now apply from ${open}.`);
}

export async function listSubscriptions(ctx: Ctx, customerId: string): Promise<Subscription[]> {
  const today = istDate(ctx.clock.now());
  const rows = await ctx.db.Subscription.find({ customerId }).sort({ createdAt: 1 }).lean();
  const prods = new Map((await ctx.db.Product.find().lean()).map((p) => [p._id, p]));
  return rows.map((r) => toSubscription(r, prods.get(r.productId) ?? { name: '', unit: '' }, today));
}

// ---------- create / update / cancel (consumer) ----------

const createSchema = z.object({
  productId: z.string().min(1),
  quantity: qty,
  frequency: frequencySchema,
  startDate: isoDate.optional(),
  offerCode: z.string().trim().min(1).optional(),
});

export async function createSubscription(ctx: Ctx, customerId: string, body: unknown) {
  const b = parse(createSchema, body);
  const open = await firstOpenDate(ctx);
  const startDate = !b.startDate || b.startDate < open.date ? open.date : b.startDate;
  const now = ctx.clock.now();
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, startDate);
    const p = await tx.Product.findById(b.productId).lean();
    if (!p || !p.isActive) throw badRequest('Product is not available');
    const id = newId();
    let trial: { offerId: string; price: number; until: string } | null = null;
    if (b.offerCode) trial = await applyTrialOffer(tx, now, customerId, b.offerCode, id, p.price, b.quantity, b.frequency, startDate);
    const row = (
      await tx.Subscription.create({
        _id: id,
        customerId,
        productId: p._id,
        quantity: b.quantity,
        frequency: b.frequency,
        startDate,
        status: 'active',
        trialOfferId: trial?.offerId ?? null,
        trialPrice: trial?.price ?? null,
        trialUntil: trial?.until ?? null,
        createdAt: now,
      })
    ).toObject();
    return { subscription: toSubscription(row, p, istDate(now)), effectiveDate: startDate, afterCutoff: open.afterCutoff };
  });
}

/** Trial pricing offer (e.g. TRY3): validated and priced on the server */
async function applyTrialOffer(
  tx: Models,
  now: Date,
  customerId: string,
  code: string,
  subscriptionId: string,
  price: number,
  quantity: number,
  frequency: FrequencyJson,
  startDate: string,
) {
  const today = istDate(now);
  const o = await tx.Offer.findOne({ code: code.toUpperCase() }).lean();
  if (!o || !o.isActive || today < o.startDate || today > o.endDate) throw badRequest('Offer is not active', 'invalid_offer');
  if (o.type !== 'trial_price' || !o.trialDays) throw badRequest('This offer is not a trial offer', 'invalid_offer');
  await assertEligible(tx, o, customerId);
  const until = addDays(startDate, o.trialDays - 1);
  const dueDays = dateRange(startDate, until).filter((d) => frequencyMatches({ frequency, startDate }, d)).length;
  await tx.OfferRedemption.create({
    _id: newId(),
    offerId: o._id,
    customerId,
    discount: Math.max(0, price - o.value) * quantity * dueDays,
    subscriptionId,
    createdAt: now,
  });
  return { offerId: o._id, price: o.value, until };
}

/** Eligibility and per-customer usage limit, shared with recharge offers */
export async function assertEligible(tx: Models, o: OfferDoc, customerId: string) {
  const used = await tx.OfferRedemption.countDocuments({ offerId: o._id, customerId });
  if (used >= o.usageLimitPerCustomer) throw badRequest('You have already used this offer', 'offer_limit_reached');
  if (o.eligibility === 'all_customers') return;
  const delivered = await tx.Order.countDocuments({ customerId, status: 'delivered' });
  const isNew = delivered === 0;
  if (o.eligibility === 'new_customers' && !isNew) throw badRequest('This offer is for new customers only', 'offer_not_eligible');
  if (o.eligibility === 'existing_customers' && isNew) throw badRequest('This offer is for existing customers only', 'offer_not_eligible');
}

const updateSchema = z.object({ quantity: qty.optional(), frequency: frequencySchema.optional() });

export async function updateSubscription(ctx: Ctx, customerId: string, subId: string, body: unknown) {
  const b = parse(updateSchema, body);
  const open = await firstOpenDate(ctx);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, open.date);
    const { s, p } = await loadSub(tx, customerId, subId);
    if (s.status === 'cancelled') throw conflict('Subscription is cancelled');
    const row = await setSub(tx, s._id, { ...(b.quantity ? { quantity: b.quantity } : {}), ...(b.frequency ? { frequency: b.frequency } : {}) });
    return { subscription: toSubscription(row, p, istDate(ctx.clock.now())), effectiveDate: open.date, afterCutoff: open.afterCutoff };
  });
}

export async function cancelSubscription(ctx: Ctx, customerId: string, subId: string) {
  const open = await firstOpenDate(ctx);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, open.date);
    const { s, p } = await loadSub(tx, customerId, subId);
    const row = await setSub(tx, s._id, { status: 'cancelled', cancelledAt: ctx.clock.now() });
    return { subscription: toSubscription(row, p, istDate(ctx.clock.now())), effectiveDate: open.date, afterCutoff: open.afterCutoff };
  });
}

// ---------- skip / pause / resume / add-on (consumer and support) ----------

/** Skip one delivery date. The date must still be open. */
export async function skipDate(ctx: Ctx, customerId: string, subId: string, date: string, by: 'customer' | 'admin') {
  parse(isoDate, date);
  const open = await firstOpenDate(ctx);
  if (date < open.date) throw tooLate(date, open.date);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, date);
    const { s, p } = await loadSub(tx, customerId, subId);
    if (s.status === 'cancelled') throw conflict('Subscription is cancelled');
    if (!frequencyMatches(s, date) || inPause(s, date))
      return { skipped: false, effectiveDate: date, afterCutoff: open.afterCutoff, message: `No ${p.name} ${p.unit} delivery on ${date}, nothing to skip` };
    if (!(await tx.Skip.exists({ subscriptionId: s._id, date })))
      await tx.Skip.create({ _id: newId(), subscriptionId: s._id, date, createdBy: by, createdAt: ctx.clock.now() });
    return { skipped: true, effectiveDate: date, afterCutoff: open.afterCutoff, message: `${p.name} ${p.unit} skipped on ${date}` };
  });
}

export async function unskipDate(ctx: Ctx, customerId: string, subId: string, date: string) {
  const open = await firstOpenDate(ctx);
  if (date < open.date) throw tooLate(date, open.date);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, date);
    const { s } = await loadSub(tx, customerId, subId);
    await tx.Skip.deleteOne({ subscriptionId: s._id, date });
    return { effectiveDate: date, afterCutoff: open.afterCutoff };
  });
}

/** Vacation pause. A start date that is already locked moves to the first open date. */
export async function pauseRange(ctx: Ctx, customerId: string, subId: string, from: string, to: string) {
  parse(isoDate, from);
  parse(isoDate, to);
  const open = await firstOpenDate(ctx);
  const start = from < open.date ? open.date : from;
  if (to < start) throw badRequest(`Pause must end on or after ${start}`);
  if (to > addDays(start, 365)) throw badRequest('Pause can be at most a year');
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, start);
    const { s, p } = await loadSub(tx, customerId, subId);
    if (s.status === 'cancelled') throw conflict('Subscription is cancelled');
    const row = await setSub(tx, s._id, { pauseFrom: start, pauseTo: to });
    return { subscription: toSubscription(row, p, istDate(ctx.clock.now())), effectiveDate: start, afterCutoff: open.afterCutoff };
  });
}

/** End a pause: deliveries restart on the first open date */
export async function resume(ctx: Ctx, customerId: string, subId: string) {
  const open = await firstOpenDate(ctx);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, open.date);
    const { s, p } = await loadSub(tx, customerId, subId);
    let set: Partial<SubRow> = {};
    if (s.pauseFrom && s.pauseTo && s.pauseTo >= open.date) {
      set = s.pauseFrom >= open.date ? { pauseFrom: null, pauseTo: null } : { pauseTo: addDays(open.date, -1) };
    }
    const row = Object.keys(set).length ? await setSub(tx, s._id, set) : s;
    return { subscription: toSubscription(row, p, istDate(ctx.clock.now())), effectiveDate: open.date, afterCutoff: open.afterCutoff };
  });
}

export async function changeQuantity(ctx: Ctx, customerId: string, subId: string, quantity: number) {
  parse(qty, quantity);
  return updateSubscription(ctx, customerId, subId, { quantity });
}

const addOnSchema = z.object({ productId: z.string().min(1), qty, date: isoDate.optional() });

/** One-off add-on. Without a date it goes on the first open date; an explicit locked date is refused. */
export async function addOn(ctx: Ctx, customerId: string, body: unknown, source: 'customer' | 'admin') {
  const b = parse(addOnSchema, body);
  const open = await firstOpenDate(ctx);
  if (b.date && b.date < open.date) throw tooLate(b.date, open.date);
  const date = b.date ?? open.date;
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    await assertStillOpen(ctx, tx, date);
    if (!(await tx.Customer.exists({ _id: customerId }))) throw notFound('Customer');
    const p = await tx.Product.findById(b.productId).lean();
    if (!p || !p.isActive) throw badRequest('Product is not available');
    const id = newId();
    await tx.AddOn.create({ _id: id, customerId, productId: p._id, qty: b.qty, date, source, createdAt: ctx.clock.now() });
    return { id, productId: p._id, productName: p.name, unit: p.unit, qty: b.qty, date, effectiveDate: date, afterCutoff: open.afterCutoff };
  });
}

// ---------- Support actions (admin on behalf of a customer) ----------

const supportSchema = z.object({
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('skip_tomorrow'), subscriptionId: z.string().min(1) }),
    z.object({ type: z.literal('pause'), subscriptionId: z.string().min(1), from: isoDate, to: isoDate }),
    z.object({ type: z.literal('resume'), subscriptionId: z.string().min(1) }),
    z.object({ type: z.literal('change_quantity'), subscriptionId: z.string().min(1), quantity: qty }),
    z.object({ type: z.literal('add_on'), productId: z.string().min(1), qty }),
  ]),
  reason: z.string().trim().min(1, 'A reason is required'),
  idempotencyKey: z.string().trim().min(1).optional(),
});

/**
 * Apply a support action. Idempotent on the key: a retry returns the first result and changes nothing.
 * Applies to tomorrow only if made before the cutoff, otherwise from the day after tomorrow.
 */
export async function supportAction(ctx: Ctx, customerId: string, body: unknown, key: string | null, actor: Actor): Promise<SupportActionResult> {
  const b = parse(supportSchema, body);
  const idem = key ?? b.idempotencyKey;
  if (!idem) throw badRequest('Idempotency-Key header or idempotencyKey is required');
  const scope = `support:${customerId}`;
  const cust = await ctx.db.Customer.findById(customerId, { name: 1 }).lean();
  if (!cust) throw notFound('Customer');
  const claim = await claimKey<SupportActionResult>(ctx.db, ctx.clock.now(), scope, idem);
  if (!claim.claimed) return claim.response;
  try {
    const result = await runSupportAction(ctx, customerId, cust.name, b.action);
    await withTx(ctx.mongo, async () => {
      const tx = ctx.db;
      await completeKey(tx, scope, idem, result.result);
      await writeAudit(tx, ctx.clock.now(), actor, {
        action: `support.${b.action.type}`,
        entity: result.entity,
        summary: `${result.result.message}. Reason: ${b.reason}`,
      });
    });
    return result.result;
  } catch (e) {
    await releaseKey(ctx.db, scope, idem);
    throw e;
  }
}

async function runSupportAction(ctx: Ctx, customerId: string, customerName: string, a: z.infer<typeof supportSchema>['action']) {
  let result: SupportActionResult;
  let summary: string;
  let entity = { type: 'customer', id: customerId, label: customerName };
  if (a.type === 'skip_tomorrow') {
    const open = await firstOpenDate(ctx);
    const r = await skipDate(ctx, customerId, a.subscriptionId, open.date, 'admin');
    result = { effectiveDate: open.date, afterCutoff: open.afterCutoff, message: r.message + (open.afterCutoff ? ' (tomorrow was already locked)' : '') };
    summary = r.message;
    entity = { type: 'subscription', id: a.subscriptionId, label: customerName };
  } else if (a.type === 'pause') {
    const r = await pauseRange(ctx, customerId, a.subscriptionId, a.from, a.to);
    result = { effectiveDate: r.effectiveDate, afterCutoff: r.afterCutoff, message: `Paused ${r.subscription.productName} ${r.subscription.unit} from ${r.effectiveDate} to ${a.to}` };
    summary = result.message;
    entity = { type: 'subscription', id: a.subscriptionId, label: customerName };
  } else if (a.type === 'resume') {
    const r = await resume(ctx, customerId, a.subscriptionId);
    result = { effectiveDate: r.effectiveDate, afterCutoff: r.afterCutoff, message: `Deliveries of ${r.subscription.productName} ${r.subscription.unit} resume on ${r.effectiveDate}` };
    summary = result.message;
    entity = { type: 'subscription', id: a.subscriptionId, label: customerName };
  } else if (a.type === 'change_quantity') {
    const r = await changeQuantity(ctx, customerId, a.subscriptionId, a.quantity);
    result = { effectiveDate: r.effectiveDate, afterCutoff: r.afterCutoff, message: `${r.subscription.productName} ${r.subscription.unit} changed to ${a.quantity} from ${r.effectiveDate}` };
    summary = result.message;
    entity = { type: 'subscription', id: a.subscriptionId, label: customerName };
  } else {
    const r = await addOn(ctx, customerId, { productId: a.productId, qty: a.qty }, 'admin');
    result = { effectiveDate: r.date, afterCutoff: r.afterCutoff, message: `Added ${a.qty} × ${r.productName} ${r.unit} on ${r.date}` };
    summary = result.message;
  }

  return { result, summary, entity };
}
