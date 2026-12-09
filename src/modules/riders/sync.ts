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
import { z } from 'zod';
import type { Models, OrderDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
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
    await ctx.db.Rider.updateOne({ _id: riderId }, { $set: { clockSkewSeconds: skew, skewMeasuredAt: now } });
    return skew;
  }
  const r = await ctx.db.Rider.findById(riderId, { clockSkewSeconds: 1 }).lean();
  return r?.clockSkewSeconds ?? 0;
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

  return withTx(ctx.mongo, async () => {
    const db = ctx.db;
    const settings = await getSettings(db);
    const order = await db.Order.findById(a.orderId).lean();

    const event = async (decision: SyncDecision, reason: string) =>
      db.RiderSyncEvent.create({
        _id: newId(),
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
    const result = async (decision: SyncDecision, reason: string, original?: SyncDecision): Promise<ActionResult> => {
      const o = await db.Order.findById(a.orderId, { status: 1 }).lean();
      return {
        actionId: a.actionId,
        orderId: a.orderId,
        decision,
        ...(original ? { originalDecision: original } : {}),
        reason,
        correctedTime: toIstIso(corrected),
        clockSkewSeconds: opts.skewSeconds,
        orderStatus: o?.status ?? 'unknown',
      };
    };

    // 1. Same actionId seen before: idempotent replay, nothing changes
    const prev = await db.RiderAction.findById(a.actionId).lean();
    if (prev) {
      const reason = `Already processed: ${prev.decision} (${prev.reason})`;
      await event('duplicate', reason);
      return result('duplicate', reason, prev.decision as SyncDecision);
    }

    // 2. Decide
    let decision: SyncDecision;
    let reason: string;
    let original: SyncDecision | undefined;
    const lockout = order ? lockoutInstant(order.date, settings.riderLockoutTime) : null;
    const graceEnd = lockout ? new Date(lockout.getTime() + settings.offlineSyncGraceMinutes * 60_000) : null;
    const lateBy = lockout ? Math.ceil((receivedAt.getTime() - lockout.getTime()) / 60_000) : 0;
    if (!order || order.riderId !== riderId) {
      decision = 'rejected_conflict';
      reason = "Order is not on this rider's route";
    } else if (corrected >= lockout!) {
      decision = 'rejected_late';
      reason = `Captured at ${toIstIso(corrected)}, after the ${settings.riderLockoutTime} lockout`;
    } else if (receivedAt > graceEnd!) {
      decision = 'rejected_late';
      reason = `Captured before the lockout but synced ${lateBy} min after it, beyond the ${settings.offlineSyncGraceMinutes} min grace`;
    } else if (order.status !== 'pending') {
      // 3. The order already has an outcome from another action
      if (order.status === a.action) {
        decision = 'duplicate';
        original = 'accepted';
        reason = `Order already marked ${order.status} by another action`;
      } else {
        decision = 'rejected_conflict';
        reason = `Order already marked ${order.status}${order.markedAt ? ` at ${toIstIso(order.markedAt)}` : ''}`;
      }
    } else if (receivedAt < lockout!) {
      decision = 'accepted';
      reason = 'Captured and received before the lockout';
    } else {
      decision = 'accepted_late';
      reason = `Captured before the lockout, synced ${lateBy} min after it (grace ${settings.offlineSyncGraceMinutes} min)`;
    }

    // 4. Claim the actionId first: the unique _id stops a concurrent copy (withTx re-runs it as a duplicate)
    await db.RiderAction.create({ _id: a.actionId, riderId, orderId: a.orderId, action: a.action, decision, reason, createdAt: receivedAt });

    // 5. Apply. The pending -> outcome flip is conditional, so two different actions can never both win.
    if ((decision === 'accepted' || decision === 'accepted_late') && order) {
      let applied: boolean;
      try {
        applied = await applyOutcome(db, receivedAt, order, a, corrected, queuedOffline);
      } catch (e) {
        // Without transactions, free the claim so the phone's retry is processed again
        if (!ctx.mongo.transactions) await db.RiderAction.deleteOne({ _id: a.actionId });
        throw e;
      }
      if (!applied) {
        decision = 'rejected_conflict';
        reason = 'Order was marked by another action at the same time';
        await db.RiderAction.updateOne({ _id: a.actionId }, { $set: { decision, reason } });
      }
    }
    await event(decision, reason);
    return result(decision, reason, original);
  });
}

async function applyOutcome(db: Models, now: Date, order: OrderDoc, a: RiderActionInput, corrected: Date, queuedOffline: boolean): Promise<boolean> {
  const proof = a.proof ? { ...a.proof, capturedAt: toIstIso(corrected) } : null;
  if (a.action === 'not_delivered') {
    const r = await db.Order.updateOne(
      { _id: order._id, status: 'pending' },
      { $set: { status: 'not_delivered', reason: a.reason!, markedAt: corrected, proof, syncedOffline: queuedOffline, actionId: a.actionId } },
    );
    return r.modifiedCount === 1;
  }
  const flipped = await db.Order.updateOne(
    { _id: order._id, status: 'pending' },
    {
      $set: {
        status: 'delivered',
        reason: null,
        markedAt: corrected,
        proof,
        bottlesCollected: a.bottlesCollected ?? null,
        cashCollected: order.paymentMode === 'cod' ? (a.cashCollected ?? 0) : (a.cashCollected ?? null),
        syncedOffline: queuedOffline,
        actionId: a.actionId,
      },
    },
  );
  if (flipped.modifiedCount !== 1) return false;
  let charged = false;
  if (order.paymentMode === 'wallet' && order.amount > 0) {
    // ledger key + the one-deduction-per-order index: charged exactly once
    await postEntry(db, {
      customerId: order.customerId,
      type: 'deduction',
      amount: -order.amount,
      description: `Delivery on ${order.date}`,
      createdBy: 'system',
      idempotencyKey: `order:${order._id}:charge`,
      orderId: order._id,
      at: now,
      allowNegative: true, // goods were handed over; the low balance warning handles top-ups
    });
    charged = true;
    await db.Order.updateOne({ _id: order._id }, { $set: { charged: true } });
  }
  const bottleChange = order.bottlesDue - (a.bottlesCollected ?? 0);
  if (bottleChange !== 0) {
    const c = await db.Customer.findOneAndUpdate({ _id: order.customerId }, { $inc: { bottlesDue: bottleChange } }, { returnDocument: 'after', projection: { bottlesDue: 1 } }).lean();
    if (c && c.bottlesDue < 0) await db.Customer.updateOne({ _id: order.customerId }, { $set: { bottlesDue: 0 } });
  }
  const paid = charged || (order.paymentMode === 'cod' && (a.cashCollected ?? 0) > 0);
  if (paid) await creditReferralIfDue(db, now, order.customerId);
  await grantMilestones(db, now, order.customerId);
  return true;
}
