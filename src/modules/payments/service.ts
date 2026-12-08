/**
 * Wallet recharges through Razorpay (test mode).
 *
 * Crediting is idempotent on the Razorpay payment id: the ledger key `razorpay:<payment_id>` is unique
 * and the payment row is locked while crediting, so checkout verification and the webhook can arrive
 * in any order, any number of times, and the wallet is credited once.
 */
import { and, desc, eq, gte, lt } from 'drizzle-orm';
import { z } from 'zod';
import { customers, offerRedemptions, payments } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { AppError, badRequest, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { addDays, istInstant, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { maybeIssueScratchCard } from '../loyalty/service.js';
import { rechargeBonus, redemptionsFor } from '../offers/service.js';
import { offers } from '../../db/schema.js';
import { postEntry } from '../wallet/service.js';
import { verifyPaymentSignature, verifyWebhookSignature } from './signature.js';
import type { Payment, PaymentMethod, PaymentStatus } from '../../types/api.js';

const unavailable = (what: string) => new AppError(503, 'payments_unavailable', `${what} is not configured on this server (set the Razorpay test keys in .env)`);

const toMethod = (m: string | null | undefined): PaymentMethod => (m === 'card' || m === 'netbanking' || m === 'upi' ? m : 'upi');

type Row = typeof payments.$inferSelect;
const toPayment = (p: Row, customerName: string): Payment => ({
  id: p.id,
  razorpayOrderId: p.razorpayOrderId,
  razorpayPaymentId: p.razorpayPaymentId,
  customerId: p.customerId,
  customerName,
  amount: p.amount,
  bonus: p.bonus,
  offerCode: p.offerCode,
  method: toMethod(p.method),
  status: p.status as PaymentStatus,
  verifiedBy: (p.verifiedBy as Payment['verifiedBy']) ?? null,
  createdAt: toIstIso(p.createdAt),
});

const createSchema = z.object({
  amount: z.number().int().min(10_000, 'Minimum recharge is ₹100').max(5_000_000, 'Maximum recharge is ₹50,000'),
  offerCode: z.string().trim().min(1).optional(),
});

export async function createRecharge(ctx: Ctx, customerId: string, body: unknown) {
  const b = parse(createSchema, body);
  if (!ctx.razorpay.keyId || !ctx.razorpay.keySecret) throw unavailable('Razorpay');
  const now = ctx.clock.now();
  // Offer is checked now so the app can show the bonus; it is re-checked when crediting
  const offer = b.offerCode ? await ctx.db.transaction((tx) => rechargeBonus(tx, now, customerId, b.offerCode!, b.amount)) : null;
  const id = newId();
  let order;
  try {
    order = await ctx.razorpay.createOrder(b.amount, id.slice(0, 40), { customerId, paymentId: id });
  } catch (e) {
    throw new AppError(502, 'razorpay_error', `Could not create the Razorpay order: ${(e as Error).message}`);
  }
  await ctx.db.insert(payments).values({
    id,
    razorpayOrderId: order.id,
    customerId,
    amount: b.amount,
    bonus: offer?.bonus ?? 0,
    offerId: offer?.offer.id ?? null,
    offerCode: offer?.offer.code ?? null,
    status: 'pending',
    createdAt: now,
  });
  return { paymentId: id, razorpayOrderId: order.id, keyId: ctx.razorpay.keyId, amount: b.amount, currency: 'INR', bonus: offer?.bonus ?? 0, offerCode: offer?.offer.code ?? null };
}

/** Credit a captured payment exactly once. Returns the payment and whether this call credited it. */
export async function creditPayment(
  ctx: Ctx,
  razorpayOrderId: string,
  razorpayPaymentId: string,
  via: 'signature' | 'webhook',
  method: string | null,
  amountCheck?: number,
) {
  return ctx.db.transaction(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.razorpayOrderId, razorpayOrderId)).for('update');
    if (!p) throw notFound('Payment');
    const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, p.customerId));
    if (p.status === 'captured') return { payment: toPayment(p, cust?.name ?? ''), credited: false };
    if (amountCheck !== undefined && amountCheck !== p.amount) throw badRequest('Captured amount does not match the order', 'amount_mismatch');
    const now = ctx.clock.now();
    const { created } = await postEntry(tx, {
      customerId: p.customerId,
      type: 'recharge',
      amount: p.amount,
      description: `Recharge via Razorpay (${toMethod(method).toUpperCase()})`,
      createdBy: 'customer',
      idempotencyKey: `razorpay:${razorpayPaymentId}`,
      paymentId: p.id,
      at: now,
    });
    let bonus = 0;
    if (created && p.offerId && p.bonus > 0) {
      const [o] = await tx.select().from(offers).where(eq(offers.id, p.offerId));
      // Usage limit is checked again at credit time, so two parallel checkouts cannot both get the bonus
      if (o && (await redemptionsFor(tx, o.id, p.customerId)) < o.usageLimitPerCustomer) {
        bonus = p.bonus;
        await postEntry(tx, {
          customerId: p.customerId,
          type: 'offer',
          amount: bonus,
          description: `Offer ${o.code}: ₹${bonus / 100} bonus on ₹${p.amount / 100} recharge`,
          createdBy: 'system',
          idempotencyKey: `razorpay:${razorpayPaymentId}:bonus`,
          paymentId: p.id,
          at: now,
        });
        await tx.insert(offerRedemptions).values({ id: newId(), offerId: o.id, customerId: p.customerId, discount: bonus, paymentId: p.id, createdAt: now }).onConflictDoNothing();
      }
    }
    const [row] = await tx
      .update(payments)
      .set({ status: 'captured', razorpayPaymentId, verifiedBy: via, method: toMethod(method), bonus, capturedAt: now })
      .where(eq(payments.id, p.id))
      .returning();
    if (created) await maybeIssueScratchCard(tx, now, ctx.random, p.customerId, p.id, p.amount);
    return { payment: toPayment(row, cust?.name ?? ''), credited: created };
  });
}

const verifySchema = z.object({
  razorpayOrderId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpaySignature: z.string().min(1),
});

/** Checkout success handler: verify the signature, then credit */
export async function verifyRecharge(ctx: Ctx, customerId: string, body: unknown) {
  const b = parse(verifySchema, body);
  if (!ctx.razorpay.keySecret) throw unavailable('Razorpay');
  if (!verifyPaymentSignature(b.razorpayOrderId, b.razorpayPaymentId, b.razorpaySignature, ctx.razorpay.keySecret))
    throw badRequest('Payment signature is invalid', 'invalid_signature');
  const [p] = await ctx.db.select().from(payments).where(and(eq(payments.razorpayOrderId, b.razorpayOrderId), eq(payments.customerId, customerId)));
  if (!p) throw notFound('Payment');
  const info = p.status === 'captured' ? null : await ctx.razorpay.fetchPayment(b.razorpayPaymentId);
  const r = await creditPayment(ctx, b.razorpayOrderId, b.razorpayPaymentId, 'signature', info?.method ?? null);
  const [c] = await ctx.db.select({ balance: customers.walletBalance }).from(customers).where(eq(customers.id, customerId));
  return { payment: r.payment, credited: r.credited, walletBalance: c.balance };
}

interface WebhookEvent {
  event: string;
  payload?: { payment?: { entity?: { id: string; order_id: string; method?: string; amount?: number } } };
}

/** Razorpay webhook: signature over the raw body with the webhook secret */
export async function handleWebhook(ctx: Ctx, rawBody: string, signature: string | undefined) {
  if (!ctx.razorpay.webhookSecret) throw unavailable('Razorpay webhook');
  if (!signature || !verifyWebhookSignature(rawBody, signature, ctx.razorpay.webhookSecret))
    throw badRequest('Webhook signature is invalid', 'invalid_signature');
  let evt: WebhookEvent;
  try {
    evt = JSON.parse(rawBody) as WebhookEvent;
  } catch {
    throw badRequest('Body is not JSON');
  }
  const pay = evt.payload?.payment?.entity;
  if (!pay?.order_id) return { ok: true, ignored: evt.event };
  const [p] = await ctx.db.select().from(payments).where(eq(payments.razorpayOrderId, pay.order_id));
  if (!p) return { ok: true, ignored: 'unknown order' }; // not ours; acknowledge so Razorpay stops retrying
  if (evt.event === 'payment.captured' || evt.event === 'order.paid') {
    const r = await creditPayment(ctx, pay.order_id, pay.id, 'webhook', pay.method ?? null, pay.amount);
    return { ok: true, credited: r.credited };
  }
  if (evt.event === 'payment.failed' && p.status === 'pending') {
    await ctx.db.update(payments).set({ status: 'failed', razorpayPaymentId: null, method: toMethod(pay.method) }).where(and(eq(payments.id, p.id), eq(payments.status, 'pending')));
  }
  return { ok: true };
}

export async function listPayments(ctx: Ctx, q: { from?: string; to?: string; status?: string; customerId?: string }): Promise<Payment[]> {
  const where = [];
  if (q.from) where.push(gte(payments.createdAt, istInstant(q.from, '00:00')));
  if (q.to) where.push(lt(payments.createdAt, istInstant(addDays(q.to, 1), '00:00')));
  if (q.status) where.push(eq(payments.status, q.status));
  if (q.customerId) where.push(eq(payments.customerId, q.customerId));
  const rows = await ctx.db
    .select({ p: payments, name: customers.name })
    .from(payments)
    .innerJoin(customers, eq(customers.id, payments.customerId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(payments.createdAt));
  return rows.map((r) => toPayment(r.p, r.name));
}
