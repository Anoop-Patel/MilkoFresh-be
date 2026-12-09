/**
 * MongoDB collections (mongoose). Every document uses a UUID string as _id.
 * Money is integer paise. Delivery dates are IST calendar dates stored as "YYYY-MM-DD" strings
 * (they sort correctly as strings). Instants are Dates.
 *
 * Unique indexes carry the idempotency guarantees (see `indexes` below each schema).
 */
import { Schema, type Connection } from 'mongoose';

export type FrequencyJson = { type: 'daily' } | { type: 'alternate' } | { type: 'weekdays'; days: number[] };
export type ProofJson = { kind: 'gps' | 'photo'; lat?: number; lng?: number; accuracyM?: number; photoUrl?: string; capturedAt?: string };

const Mixed = Schema.Types.Mixed;
const str = { type: String, required: true } as const;
const optStr = { type: String, default: null } as const;
const optNum = { type: Number, default: null } as const;
const optDate = { type: Date, default: null } as const;
const num = (d?: number) => (d === undefined ? { type: Number, required: true } : { type: Number, default: d });
const bool = (d: boolean) => ({ type: Boolean, default: d });
const opts = { versionKey: false as const, minimize: false };

// ---------- Document types ----------
export interface AdminDoc { _id: string; name: string; email: string; passwordHash: string; createdAt: Date }
export interface SettingDoc { _id: string; data: unknown; updatedAt: Date }
export interface ProductDoc { _id: string; name: string; category: string; unit: string; price: number; isActive: boolean; returnableBottle: boolean; createdAt: Date }
export interface RiderDoc { _id: string; name: string; phone: string; isActive: boolean; routeName: string; clockSkewSeconds: number; skewMeasuredAt: Date | null; createdAt: Date }
export interface CustomerDoc {
  _id: string; name: string; phone: string; address: string; area: string; lat: number; lng: number; deliveryInstructions: string;
  /** Kept equal to the sum of the wallet ledger */
  walletBalance: number;
  paymentMode: string; referralCode: string; riderId: string | null; routeSequence: number | null; bottlesDue: number; deviceId: string | null; createdAt: Date;
}
export interface SubscriptionDoc {
  _id: string; customerId: string; productId: string; quantity: number; frequency: FrequencyJson; startDate: string;
  /** active | cancelled ("paused" is derived from the pause range) */
  status: string;
  pauseFrom: string | null; pauseTo: string | null;
  trialOfferId: string | null; trialPrice: number | null; trialUntil: string | null;
  createdAt: Date; cancelledAt: Date | null;
}
export interface SkipDoc { _id: string; subscriptionId: string; date: string; createdBy: string; createdAt: Date }
export interface AddOnDoc { _id: string; customerId: string; productId: string; qty: number; date: string; unitPrice: number | null; source: string; createdAt: Date }
/** _id = delivery date. Written at the first request after the cutoff; never removed (sticky lock). */
export interface DemandLockDoc { _id: string; lockedAt: Date; generatedAt: Date | null }
export interface OrderItem { productId: string; productName: string; unit: string; qty: number; unitPrice: number; addOn: boolean; subscriptionId: string | null; returnable: boolean }
export interface OrderDoc {
  _id: string; customerId: string; date: string; riderId: string | null; routeSequence: number; amount: number; paymentMode: string;
  /** pending | delivered | not_delivered */
  status: string;
  charged: boolean; markedAt: Date | null; reason: string | null; proof: ProofJson | null; bottlesDue: number; bottlesCollected: number | null;
  cashDue: number | null; cashCollected: number | null; syncedOffline: boolean; actionId: string | null; items: OrderItem[]; createdAt: Date;
}
export interface WalletEntryDoc {
  _id: string; customerId: string; type: string; amount: number; balanceAfter: number; description: string; reason: string | null; createdBy: string;
  idempotencyKey: string; orderId: string | null; paymentId: string | null; createdAt: Date;
}
export interface IdempotencyDoc { _id: string; scope: string; key: string; response: unknown; createdAt: Date }
export interface RiderActionDoc { _id: string; riderId: string; orderId: string; action: string; decision: string; reason: string; createdAt: Date }
export interface RiderSyncEventDoc {
  _id: string; actionId: string; riderId: string; orderId: string; action: string; deviceTime: Date; receivedAt: Date; correctedTime: Date;
  clockSkewSeconds: number; queuedOffline: boolean; decision: string; reason: string;
}
export interface OfferDoc {
  _id: string; code: string; title: string; description: string; type: string; value: number; minRecharge: number | null; trialDays: number | null;
  maxDiscount: number | null; eligibility: string; startDate: string; endDate: string; usageLimitPerCustomer: number; isActive: boolean; createdAt: Date;
}
export interface OfferRedemptionDoc { _id: string; offerId: string; customerId: string; discount: number; paymentId: string | null; subscriptionId: string | null; createdAt: Date }
export interface ComplaintDoc {
  _id: string; customerId: string; orderId: string; deliveryDate: string; type: string; description: string; photoUrl: string | null; status: string;
  refundAmount: number | null; resolutionNote: string | null; createdAt: Date; resolvedAt: Date | null;
}
export interface PaymentDoc {
  _id: string; razorpayOrderId: string; razorpayPaymentId: string | null; customerId: string; amount: number; bonus: number; offerId: string | null;
  offerCode: string | null; method: string; status: string; verifiedBy: string | null; createdAt: Date; capturedAt: Date | null;
}
export interface MilestoneDoc { _id: string; streakDays: number; badge: string; rewardKind: string; rewardAmount: number; rewardProductId: string | null; rewardQty: number | null; isActive: boolean }
export interface RewardGrantDoc {
  _id: string; customerId: string; milestoneId: string; badge: string; streakDays: number; rewardKind: string; value: number; productName: string | null; grantedAt: Date;
}
export interface ReferralDoc { _id: string; code: string; referrerId: string; refereeId: string; status: string; blockReason: string | null; createdAt: Date; creditedAt: Date | null }
export interface ScratchCardDoc { _id: string; customerId: string; paymentId: string; prize: string; amount: number; scratched: boolean; scratchedAt: Date | null; createdAt: Date }
export interface AuditDoc {
  _id: string; at: Date; actorType: string; actorId: string; actorName: string; action: string; entityType: string; entityId: string; entityLabel: string;
  summary: string; changes: { field: string; from: unknown; to: unknown }[] | null;
}

// ---------- Schemas ----------
const admin = new Schema<AdminDoc>({ _id: str, name: str, email: str, passwordHash: str, createdAt: { type: Date, required: true } }, opts);
admin.index({ email: 1 }, { unique: true });

const setting = new Schema<SettingDoc>({ _id: str, data: { type: Mixed, required: true }, updatedAt: { type: Date, required: true } }, opts);

const product = new Schema<ProductDoc>(
  { _id: str, name: str, category: str, unit: str, price: num(), isActive: bool(true), returnableBottle: bool(false), createdAt: { type: Date, required: true } },
  opts,
);

const rider = new Schema<RiderDoc>(
  { _id: str, name: str, phone: str, isActive: bool(true), routeName: { type: String, default: '' }, clockSkewSeconds: num(0), skewMeasuredAt: optDate, createdAt: { type: Date, required: true } },
  opts,
);
rider.index({ phone: 1 }, { unique: true });

const customer = new Schema<CustomerDoc>(
  {
    _id: str, name: str, phone: str, address: { type: String, default: '' }, area: { type: String, default: '' }, lat: num(0), lng: num(0),
    deliveryInstructions: { type: String, default: '' }, walletBalance: num(0), paymentMode: { type: String, default: 'wallet' }, referralCode: str,
    riderId: optStr, routeSequence: optNum, bottlesDue: num(0), deviceId: optStr, createdAt: { type: Date, required: true },
  },
  opts,
);
customer.index({ phone: 1 }, { unique: true });
customer.index({ referralCode: 1 }, { unique: true });
customer.index({ riderId: 1 });

const subscription = new Schema<SubscriptionDoc>(
  {
    _id: str, customerId: str, productId: str, quantity: num(), frequency: { type: Mixed, required: true }, startDate: str, status: { type: String, default: 'active' },
    pauseFrom: optStr, pauseTo: optStr, trialOfferId: optStr, trialPrice: optNum, trialUntil: optStr, createdAt: { type: Date, required: true }, cancelledAt: optDate,
  },
  opts,
);
subscription.index({ customerId: 1 });

const skip = new Schema<SkipDoc>({ _id: str, subscriptionId: str, date: str, createdBy: { type: String, default: 'customer' }, createdAt: { type: Date, required: true } }, opts);
skip.index({ subscriptionId: 1, date: 1 }, { unique: true });
skip.index({ date: 1 });

const addOn = new Schema<AddOnDoc>(
  { _id: str, customerId: str, productId: str, qty: num(), date: str, unitPrice: optNum, source: { type: String, default: 'customer' }, createdAt: { type: Date, required: true } },
  opts,
);
addOn.index({ date: 1 });
addOn.index({ customerId: 1, date: 1 });

const demandLock = new Schema<DemandLockDoc>({ _id: str, lockedAt: { type: Date, required: true }, generatedAt: optDate }, opts);

const orderItem = new Schema<OrderItem>(
  { productId: str, productName: str, unit: str, qty: num(), unitPrice: num(), addOn: bool(false), subscriptionId: optStr, returnable: bool(false) },
  { _id: false, versionKey: false },
);
const order = new Schema<OrderDoc>(
  {
    _id: str, customerId: str, date: str, riderId: optStr, routeSequence: num(0), amount: num(), paymentMode: { type: String, default: 'wallet' },
    status: { type: String, default: 'pending' }, charged: bool(false), markedAt: optDate, reason: optStr, proof: { type: Mixed, default: null },
    bottlesDue: num(0), bottlesCollected: optNum, cashDue: optNum, cashCollected: optNum, syncedOffline: bool(false), actionId: optStr,
    items: { type: [orderItem], default: [] }, createdAt: { type: Date, required: true },
  },
  opts,
);
order.index({ customerId: 1, date: 1 }, { unique: true });
order.index({ date: 1, riderId: 1 });

const walletEntry = new Schema<WalletEntryDoc>(
  {
    _id: str, customerId: str, type: str, amount: num(), balanceAfter: num(), description: str, reason: optStr, createdBy: str, idempotencyKey: str,
    orderId: optStr, paymentId: optStr, createdAt: { type: Date, required: true },
  },
  opts,
);
walletEntry.index({ idempotencyKey: 1 }, { unique: true });
walletEntry.index({ customerId: 1, createdAt: -1 });
walletEntry.index({ createdAt: 1, type: 1 });
// An order can be charged once, whatever key a caller uses
walletEntry.index({ orderId: 1 }, { unique: true, partialFilterExpression: { type: 'deduction', orderId: { $type: 'string' } }, name: 'charge_once_per_order' });

const idem = new Schema<IdempotencyDoc>({ _id: str, scope: str, key: str, response: { type: Mixed, default: null }, createdAt: { type: Date, required: true } }, opts);

/** _id = the phone's actionId: one outcome per action */
const riderAction = new Schema<RiderActionDoc>(
  { _id: str, riderId: str, orderId: str, action: str, decision: str, reason: { type: String, default: '' }, createdAt: { type: Date, required: true } },
  opts,
);

const syncEvent = new Schema<RiderSyncEventDoc>(
  {
    _id: str, actionId: str, riderId: str, orderId: str, action: str, deviceTime: { type: Date, required: true }, receivedAt: { type: Date, required: true },
    correctedTime: { type: Date, required: true }, clockSkewSeconds: num(), queuedOffline: { type: Boolean, required: true }, decision: str, reason: str,
  },
  opts,
);
syncEvent.index({ receivedAt: -1 });
syncEvent.index({ orderId: 1 });

const offer = new Schema<OfferDoc>(
  {
    _id: str, code: str, title: str, description: { type: String, default: '' }, type: str, value: num(), minRecharge: optNum, trialDays: optNum, maxDiscount: optNum,
    eligibility: str, startDate: str, endDate: str, usageLimitPerCustomer: num(1), isActive: bool(true), createdAt: { type: Date, required: true },
  },
  opts,
);
offer.index({ code: 1 }, { unique: true });

const redemption = new Schema<OfferRedemptionDoc>(
  { _id: str, offerId: str, customerId: str, discount: num(), paymentId: optStr, subscriptionId: optStr, createdAt: { type: Date, required: true } },
  opts,
);
redemption.index({ offerId: 1, customerId: 1 });
redemption.index({ paymentId: 1 }, { unique: true, partialFilterExpression: { paymentId: { $type: 'string' } } });

const complaint = new Schema<ComplaintDoc>(
  {
    _id: str, customerId: str, orderId: str, deliveryDate: str, type: str, description: str, photoUrl: optStr, status: { type: String, default: 'open' },
    refundAmount: optNum, resolutionNote: optStr, createdAt: { type: Date, required: true }, resolvedAt: optDate,
  },
  opts,
);
complaint.index({ status: 1, createdAt: -1 });

const payment = new Schema<PaymentDoc>(
  {
    _id: str, razorpayOrderId: str, razorpayPaymentId: optStr, customerId: str, amount: num(), bonus: num(0), offerId: optStr, offerCode: optStr,
    method: { type: String, default: 'upi' }, status: { type: String, default: 'pending' }, verifiedBy: optStr, createdAt: { type: Date, required: true }, capturedAt: optDate,
  },
  opts,
);
payment.index({ razorpayOrderId: 1 }, { unique: true });
payment.index({ razorpayPaymentId: 1 }, { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: 'string' } } });
payment.index({ createdAt: -1 });

const milestone = new Schema<MilestoneDoc>(
  { _id: str, streakDays: num(), badge: str, rewardKind: str, rewardAmount: num(0), rewardProductId: optStr, rewardQty: optNum, isActive: bool(true) },
  opts,
);

const rewardGrant = new Schema<RewardGrantDoc>(
  {
    _id: str, customerId: str, milestoneId: str, badge: str, streakDays: num(), rewardKind: str, value: num(), productName: optStr, grantedAt: { type: Date, required: true },
  },
  opts,
);
rewardGrant.index({ customerId: 1, milestoneId: 1 }, { unique: true });

const referral = new Schema<ReferralDoc>(
  { _id: str, code: str, referrerId: str, refereeId: str, status: { type: String, default: 'pending' }, blockReason: optStr, createdAt: { type: Date, required: true }, creditedAt: optDate },
  opts,
);
referral.index({ refereeId: 1 }, { unique: true });
referral.index({ referrerId: 1 });

const scratchCard = new Schema<ScratchCardDoc>(
  { _id: str, customerId: str, paymentId: str, prize: str, amount: num(), scratched: bool(false), scratchedAt: optDate, createdAt: { type: Date, required: true } },
  opts,
);
scratchCard.index({ paymentId: 1 }, { unique: true });

const audit = new Schema<AuditDoc>(
  {
    _id: str, at: { type: Date, required: true }, actorType: str, actorId: str, actorName: str, action: str, entityType: str, entityId: str, entityLabel: str,
    summary: str, changes: { type: Mixed, default: null },
  },
  opts,
);
audit.index({ at: -1 });
audit.index({ entityType: 1, entityId: 1 });

export function createModels(conn: Connection) {
  return {
    Admin: conn.model('Admin', admin, 'admins'),
    Setting: conn.model('Setting', setting, 'settings'),
    Product: conn.model('Product', product, 'products'),
    Rider: conn.model('Rider', rider, 'riders'),
    Customer: conn.model('Customer', customer, 'customers'),
    Subscription: conn.model('Subscription', subscription, 'subscriptions'),
    Skip: conn.model('Skip', skip, 'skips'),
    AddOn: conn.model('AddOn', addOn, 'add_ons'),
    DemandLock: conn.model('DemandLock', demandLock, 'demand_locks'),
    Order: conn.model('Order', order, 'orders'),
    WalletEntry: conn.model('WalletEntry', walletEntry, 'wallet_entries'),
    Idempotency: conn.model('Idempotency', idem, 'idempotency_keys'),
    RiderAction: conn.model('RiderAction', riderAction, 'rider_actions'),
    RiderSyncEvent: conn.model('RiderSyncEvent', syncEvent, 'rider_sync_events'),
    Offer: conn.model('Offer', offer, 'offers'),
    OfferRedemption: conn.model('OfferRedemption', redemption, 'offer_redemptions'),
    Complaint: conn.model('Complaint', complaint, 'complaints'),
    Payment: conn.model('Payment', payment, 'payments'),
    Milestone: conn.model('Milestone', milestone, 'milestones'),
    RewardGrant: conn.model('RewardGrant', rewardGrant, 'reward_grants'),
    Referral: conn.model('Referral', referral, 'referrals'),
    ScratchCard: conn.model('ScratchCard', scratchCard, 'scratch_cards'),
    Audit: conn.model('Audit', audit, 'audit_events'),
  };
}

export type Models = ReturnType<typeof createModels>;
