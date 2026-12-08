/**
 * Rider stop actions (online and offline-queued).
 *
 * - actionId (UUID made on the phone) is the idempotency key: a repeat returns 'duplicate' and the
 *   original outcome, and changes nothing.
 * - Clock skew: every rider request carries X-Device-Time. skew = deviceClock - serverClock, so the
 *   corrected time of an action is deviceTime - skew.
 * - Lockout (default 07:00 IST on the delivery date):
 *     corrected < lockout and received < lockout            -> accepted
 *     corrected < lockout, received within grace after it    -> accepted_late
 *     corrected < lockout, received after the grace          -> rejected_late
 *     corrected >= lockout                                   -> rejected_late
 * - A second, different outcome for an order that already has one -> rejected_conflict.
 * - Every action, whatever the decision, is written as a rider_sync_events row.
 * - delivered charges the wallet exactly once (ledger key order:<id>:charge); not_delivered never charges.
 */
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { customers, orders, riderActions, riders, riderSyncEvents } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { lockoutInstant, toIstIso } from '../../lib/time.js';
import { creditReferralIfDue, grantMilestones } from '../loyalty/service.js';
import { getSettings } from '../settings/store.js';
import { postEntry } from '../wallet/service.js';
import type { SyncDecision } from '../../types/api.js';

/** Actions older than this between capture and receipt count as queued offline */
const OFFLINE_THRESHOLD_MS = 2 * 60_000;

export const riderActionSchema = z
  .object({
    actionId: z.string().uuid('actionId must be a UUID'),
    orderId: z.string().min(1),
    action: z.enum(['delivered', 'not_delivered']),
    reason: z.enum(['customer_unavailable', 'gate_locked', 'address_not_found', 'missed_delivery_window']).optional(),
    bottlesCollected: z.number().int().min(0).max(100).optional(),
    cashCollected: z.number().int().min(0).optional(),
    deviceTime: z.string().datetime({ offset: true, message: 'deviceTime must be an ISO-8601 timestamp' }),
    proof: z
      .object({
        kind: z.enum(['gps', 'photo']),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        accuracyM: z.number().min(0).optional(),
        photoUrl: z.string().url().optional(),
      })
      .optional(),
  })
  .refine((a) => a.action !== 'not_delivered' || !!a.reason, { message: 'reason is required when not delivered', path: ['reason'] });

export type RiderActionInput = z.infer<typeof riderActionSchema>;

export interface ActionResult {
  actionId: string;
  orderId: string;
  decision: SyncDecision;
  /** For a duplicate: what the first copy of this action decided */
  originalDecision?: SyncDecision;
  reason: string;
  correctedTime: string;
  clockSkewSeconds: number;
  orderStatus: string;
}

/**
 * Measure the phone's clock offset from the X-Device-Time header of this request and remember it.
 * Without the header the last measured offset is used.
 */
export async function measureSkew(ctx: Ctx, riderId: string, header: string | undefined): Promise<number> {
  const now = ctx.clock.now();
  const device = header ? new Date(header) : null;
  if (device && !Number.isNaN(device.getTime())) {
    const skew = Math.round((device.getTime() - now.getTime()) / 1000);
    await ctx.db.update(riders).set({ clockSkewSeconds: skew, skewMeasuredAt: now }).where(eq(riders.id, riderId));
    return skew;
  }
  const [r] = await ctx.db.select({ skew: riders.clockSkewSeconds }).from(riders).where(eq(riders.id, riderId));
  return r?.skew ?? 0;
}

export async function processAction(
  ctx: Ctx,
  riderId: string,
  raw: unknown,
  opts: { skewSeconds: number; viaSync: boolean },
): Promise<ActionResult> {
  const parsed = riderActionSchema.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw badRequest(`${i.path.join('.')}: ${i.message}`);
  }
  const a = parsed.data;
  const receivedAt = ctx.clock.now();
  const deviceTime = new Date(a.deviceTime);
  let corrected = new Date(deviceTime.getTime() - opts.skewSeconds * 1000);
  if (corrected > receivedAt) corrected = receivedAt; // a phone cannot capture in the future
  const queuedOffline = opts.viaSync || receivedAt.getTime() - corrected.getTime() > OFFLINE_THRESHOLD_MS;

  return ctx.db.transaction(async (tx) => {
    const settings = await getSettings(tx);
    const [order] = await tx.select().from(orders).where(eq(orders.id, a.orderId)).for('update');

    const record = async (decision: SyncDecision, reason: string, original?: SyncDecision) => {
      await tx.insert(riderSyncEvents).values({
        id: newId(),
        actionId: a.actionId,
        riderId,
        orderId: a.orderId,
        action: a.action,
        deviceTime,
        receivedAt,
        correctedTime: corrected,
        clockSkewSeconds: opts.skewSeconds,
        queuedOffline,
        decision,
        reason,
      });
      if (!original)
        await tx
          .insert(riderActions)
          .values({ actionId: a.actionId, riderId, orderId: a.orderId, action: a.action, decision, reason, createdAt: receivedAt })
          .onConflictDoNothing();
      const [o] = order ? await tx.select({ status: orders.status }).from(orders).where(eq(orders.id, a.orderId)) : [];
      return {
        actionId: a.actionId,
        orderId: a.orderId,
        decision,
        ...(original ? { originalDecision: original } : {}),
        reason,
        correctedTime: toIstIso(corrected),
        clockSkewSeconds: opts.skewSeconds,
        orderStatus: o?.status ?? 'unknown',
      } satisfies ActionResult;
    };

    // 1. Same actionId seen before: idempotent replay
    const [prev] = await tx.select().from(riderActions).where(eq(riderActions.actionId, a.actionId));
    if (prev) return record('duplicate', `Already processed: ${prev.decision} (${prev.reason})`, prev.decision as SyncDecision);

    // 2. The order must be on this rider's route
    if (!order || order.riderId !== riderId) return record('rejected_conflict', 'Order is not on this rider\'s route');

    // 3. Lockout and offline grace, on the corrected capture time
    const lockout = lockoutInstant(order.date, settings.riderLockoutTime);
    const graceEnd = new Date(lockout.getTime() + settings.offlineSyncGraceMinutes * 60_000);
    let decision: SyncDecision;
    let reason: string;
    if (corrected >= lockout) {
      decision = 'rejected_late';
      reason = `Captured at ${toIstIso(corrected)}, after the ${settings.riderLockoutTime} lockout`;
    } else if (receivedAt < lockout) {
      decision = 'accepted';
      reason = 'Captured and received before the lockout';
    } else if (receivedAt <= graceEnd) {
      decision = 'accepted_late';
      reason = `Captured before the lockout, synced ${Math.ceil((receivedAt.getTime() - lockout.getTime()) / 60_000)} min after it (grace ${settings.offlineSyncGraceMinutes} min)`;
    } else {
      decision = 'rejected_late';
      reason = `Captured before the lockout but synced ${Math.ceil((receivedAt.getTime() - lockout.getTime()) / 60_000)} min after it, beyond the ${settings.offlineSyncGraceMinutes} min grace`;
    }
    if (decision === 'rejected_late') return record(decision, reason);

    // 4. The order already has an outcome from another action
    if (order.status !== 'pending') {
      if (order.status === a.action) return record('duplicate', `Order already marked ${order.status} by another action`, 'accepted');
      return record('rejected_conflict', `Order already marked ${order.status}${order.markedAt ? ` at ${toIstIso(order.markedAt)}` : ''}`);
    }

    // 5. Apply
    await applyOutcome(tx, receivedAt, order, a, corrected, queuedOffline);
    return record(decision, reason);
  });
}

async function applyOutcome(
  tx: Db,
  now: Date,
  order: typeof orders.$inferSelect,
  a: RiderActionInput,
  corrected: Date,
  queuedOffline: boolean,
) {
  const proof = a.proof ? { ...a.proof, capturedAt: toIstIso(corrected) } : null;
  if (a.action === 'not_delivered') {
    await tx
      .update(orders)
      .set({ status: 'not_delivered', reason: a.reason!, markedAt: corrected, proof, syncedOffline: queuedOffline, actionId: a.actionId })
      .where(eq(orders.id, order.id));
    return;
  }
  let charged = false;
  if (order.paymentMode === 'wallet' && order.amount > 0) {
    await postEntry(tx, {
      customerId: order.customerId,
      type: 'deduction',
      amount: -order.amount,
      description: `Delivery on ${order.date}`,
      createdBy: 'system',
      idempotencyKey: `order:${order.id}:charge`,
      orderId: order.id,
      at: now,
      allowNegative: true, // goods were handed over; the low balance warning handles top-ups
    });
    charged = true;
  }
  await tx
    .update(orders)
    .set({
      status: 'delivered',
      reason: null,
      markedAt: corrected,
      proof,
      bottlesCollected: a.bottlesCollected ?? null,
      cashCollected: order.paymentMode === 'cod' ? (a.cashCollected ?? 0) : (a.cashCollected ?? null),
      syncedOffline: queuedOffline,
      actionId: a.actionId,
      charged,
    })
    .where(eq(orders.id, order.id));
  const bottleChange = order.bottlesDue - (a.bottlesCollected ?? 0);
  if (bottleChange !== 0)
    await tx
      .update(customers)
      .set({ bottlesDue: sql`greatest(0, ${customers.bottlesDue} + ${bottleChange})` })
      .where(eq(customers.id, order.customerId));
  const paid = charged || (order.paymentMode === 'cod' && (a.cashCollected ?? 0) > 0);
  if (paid) await creditReferralIfDue(tx, now, order.customerId);
  await grantMilestones(tx, now, order.customerId);
}
