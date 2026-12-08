/**
 * Database schema (Drizzle, Postgres dialect; runs on PGlite locally and Postgres in production).
 * Money columns are integer paise. Delivery dates are `date` (IST calendar date, returned as "YYYY-MM-DD").
 * Instants are `timestamptz`.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const day = (name: string) => date(name, { mode: 'string' });

export type FrequencyJson = { type: 'daily' } | { type: 'alternate' } | { type: 'weekdays'; days: number[] };
export type ProofJson = {
  kind: 'gps' | 'photo';
  lat?: number;
  lng?: number;
  accuracyM?: number;
  photoUrl?: string;
  capturedAt?: string;
};

export const admins = pgTable('admins', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** Single-row key/value config tables (id = 'default') */
export const appSettings = pgTable('app_settings', {
  id: text('id').primaryKey(),
  data: jsonb('data').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const products = pgTable('products', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  unit: text('unit').notNull(),
  price: integer('price').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  returnableBottle: boolean('returnable_bottle').notNull().default(false),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const riders = pgTable('riders', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone').notNull().unique(),
  isActive: boolean('is_active').notNull().default(true),
  routeName: text('route_name').notNull().default(''),
  /** Phone clock minus server clock, measured from X-Device-Time on the rider's last request */
  clockSkewSeconds: integer('clock_skew_seconds').notNull().default(0),
  skewMeasuredAt: ts('skew_measured_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const customers = pgTable(
  'customers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    phone: text('phone').notNull().unique(),
    address: text('address').notNull().default(''),
    area: text('area').notNull().default(''),
    lat: doublePrecision('lat').notNull().default(0),
    lng: doublePrecision('lng').notNull().default(0),
    deliveryInstructions: text('delivery_instructions').notNull().default(''),
    /** Kept equal to the sum of wallet_entries.amount, updated in the same transaction */
    walletBalance: integer('wallet_balance').notNull().default(0),
    paymentMode: text('payment_mode').notNull().default('wallet'),
    referralCode: text('referral_code').notNull().unique(),
    riderId: text('rider_id').references(() => riders.id),
    routeSequence: integer('route_sequence'),
    bottlesDue: integer('bottles_due').notNull().default(0),
    deviceId: text('device_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('customers_rider_idx').on(t.riderId)],
);

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull().references(() => customers.id),
    productId: text('product_id').notNull().references(() => products.id),
    quantity: integer('quantity').notNull(),
    frequency: jsonb('frequency').$type<FrequencyJson>().notNull(),
    startDate: day('start_date').notNull(),
    /** active | cancelled. "paused" is derived from the pause range */
    status: text('status').notNull().default('active'),
    pauseFrom: day('pause_from'),
    pauseTo: day('pause_to'),
    /** Trial pricing (offer type trial_price) applies from startDate to trialUntil inclusive */
    trialOfferId: text('trial_offer_id'),
    trialPrice: integer('trial_price'),
    trialUntil: day('trial_until'),
    createdAt: ts('created_at').notNull().defaultNow(),
    cancelledAt: ts('cancelled_at'),
  },
  (t) => [index('subscriptions_customer_idx').on(t.customerId)],
);

export const skips = pgTable(
  'skips',
  {
    id: text('id').primaryKey(),
    subscriptionId: text('subscription_id').notNull().references(() => subscriptions.id),
    date: day('date').notNull(),
    createdBy: text('created_by').notNull().default('customer'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('skips_sub_date_uq').on(t.subscriptionId, t.date)],
);

export const addOns = pgTable(
  'add_ons',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull().references(() => customers.id),
    productId: text('product_id').notNull().references(() => products.id),
    qty: integer('qty').notNull(),
    date: day('date').notNull(),
    /** Overrides the product price (0 for a free milestone add-on) */
    unitPrice: integer('unit_price'),
    /** customer | admin | reward */
    source: text('source').notNull().default('customer'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('add_ons_date_idx').on(t.date)],
);

/**
 * A delivery date is locked once the order cutoff passed. The row is written on the first request
 * after the cutoff (no cron) and never removed, so the sheet stays locked if settings change later.
 * Orders for the date are generated in the same transaction.
 */
export const demandLocks = pgTable('demand_locks', {
  deliveryDate: day('delivery_date').primaryKey(),
  lockedAt: ts('locked_at').notNull(),
  generatedAt: ts('generated_at').notNull(),
});

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull().references(() => customers.id),
    date: day('date').notNull(),
    riderId: text('rider_id').references(() => riders.id),
    routeSequence: integer('route_sequence').notNull().default(0),
    amount: integer('amount').notNull(),
    paymentMode: text('payment_mode').notNull().default('wallet'),
    /** pending | delivered | not_delivered (a pending order past the lockout reads as missed) */
    status: text('status').notNull().default('pending'),
    charged: boolean('charged').notNull().default(false),
    markedAt: ts('marked_at'),
    reason: text('reason'),
    proof: jsonb('proof').$type<ProofJson>(),
    bottlesDue: integer('bottles_due').notNull().default(0),
    bottlesCollected: integer('bottles_collected'),
    cashDue: integer('cash_due'),
    cashCollected: integer('cash_collected'),
    syncedOffline: boolean('synced_offline').notNull().default(false),
    actionId: text('action_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('orders_customer_date_uq').on(t.customerId, t.date), index('orders_date_idx').on(t.date)],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull().references(() => orders.id),
    productId: text('product_id').notNull().references(() => products.id),
    productName: text('product_name').notNull(),
    unit: text('unit').notNull(),
    qty: integer('qty').notNull(),
    unitPrice: integer('unit_price').notNull(),
    addOn: boolean('add_on').notNull().default(false),
    subscriptionId: text('subscription_id'),
    returnable: boolean('returnable').notNull().default(false),
  },
  (t) => [index('order_items_order_idx').on(t.orderId)],
);

/** Wallet ledger. idempotency_key is unique so a charge/credit can never be applied twice. */
export const walletEntries = pgTable(
  'wallet_entries',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull().references(() => customers.id),
    type: text('type').notNull(),
    amount: integer('amount').notNull(),
    balanceAfter: integer('balance_after').notNull(),
    description: text('description').notNull(),
    reason: text('reason'),
    createdBy: text('created_by').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    orderId: text('order_id'),
    paymentId: text('payment_id'),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('wallet_entries_idem_uq').on(t.idempotencyKey),
    index('wallet_entries_customer_idx').on(t.customerId),
  ],
);

/** Stored responses of idempotent admin mutations (Idempotency-Key header) */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    response: jsonb('response').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] })],
);

/** First outcome of each rider actionId (the phone's idempotency key) */
export const riderActions = pgTable('rider_actions', {
  actionId: text('action_id').primaryKey(),
  riderId: text('rider_id').notNull(),
  orderId: text('order_id').notNull(),
  action: text('action').notNull(),
  decision: text('decision').notNull(),
  reason: text('reason').notNull(),
  createdAt: ts('created_at').notNull(),
});

/** Every action a rider phone sent, including duplicates and rejections */
export const riderSyncEvents = pgTable(
  'rider_sync_events',
  {
    id: text('id').primaryKey(),
    actionId: text('action_id').notNull(),
    riderId: text('rider_id').notNull(),
    orderId: text('order_id').notNull(),
    action: text('action').notNull(),
    deviceTime: ts('device_time').notNull(),
    receivedAt: ts('received_at').notNull(),
    correctedTime: ts('corrected_time').notNull(),
    clockSkewSeconds: integer('clock_skew_seconds').notNull(),
    queuedOffline: boolean('queued_offline').notNull(),
    decision: text('decision').notNull(),
    reason: text('reason').notNull(),
  },
  (t) => [index('rider_sync_events_received_idx').on(t.receivedAt)],
);

export const offers = pgTable('offers', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  type: text('type').notNull(),
  value: integer('value').notNull(),
  minRecharge: integer('min_recharge'),
  trialDays: integer('trial_days'),
  maxDiscount: integer('max_discount'),
  eligibility: text('eligibility').notNull(),
  startDate: day('start_date').notNull(),
  endDate: day('end_date').notNull(),
  usageLimitPerCustomer: integer('usage_limit_per_customer').notNull().default(1),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const offerRedemptions = pgTable(
  'offer_redemptions',
  {
    id: text('id').primaryKey(),
    offerId: text('offer_id').notNull().references(() => offers.id),
    customerId: text('customer_id').notNull().references(() => customers.id),
    discount: integer('discount').notNull(),
    paymentId: text('payment_id'),
    subscriptionId: text('subscription_id'),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [uniqueIndex('offer_redemptions_payment_uq').on(t.paymentId)],
);

export const complaints = pgTable('complaints', {
  id: text('id').primaryKey(),
  customerId: text('customer_id').notNull().references(() => customers.id),
  orderId: text('order_id').notNull(),
  deliveryDate: day('delivery_date').notNull(),
  type: text('type').notNull(),
  description: text('description').notNull(),
  photoUrl: text('photo_url'),
  status: text('status').notNull().default('open'),
  refundAmount: integer('refund_amount'),
  resolutionNote: text('resolution_note'),
  createdAt: ts('created_at').notNull(),
  resolvedAt: ts('resolved_at'),
});

/** Razorpay (test mode) recharge attempts */
export const payments = pgTable(
  'payments',
  {
    id: text('id').primaryKey(),
    razorpayOrderId: text('razorpay_order_id').notNull(),
    razorpayPaymentId: text('razorpay_payment_id'),
    customerId: text('customer_id').notNull().references(() => customers.id),
    amount: integer('amount').notNull(),
    bonus: integer('bonus').notNull().default(0),
    offerId: text('offer_id'),
    offerCode: text('offer_code'),
    method: text('method').notNull().default('upi'),
    /** pending | captured | failed */
    status: text('status').notNull().default('pending'),
    verifiedBy: text('verified_by'),
    createdAt: ts('created_at').notNull(),
    capturedAt: ts('captured_at'),
  },
  (t) => [
    uniqueIndex('payments_rzp_order_uq').on(t.razorpayOrderId),
    uniqueIndex('payments_rzp_payment_uq').on(t.razorpayPaymentId).where(sql`${t.razorpayPaymentId} is not null`),
  ],
);

export const milestones = pgTable('milestones', {
  id: text('id').primaryKey(),
  streakDays: integer('streak_days').notNull(),
  badge: text('badge').notNull(),
  rewardKind: text('reward_kind').notNull(),
  rewardAmount: integer('reward_amount').notNull().default(0),
  rewardProductId: text('reward_product_id'),
  rewardQty: integer('reward_qty'),
  isActive: boolean('is_active').notNull().default(true),
});

/** One row per milestone per customer, enforced by the unique index */
export const rewardGrants = pgTable(
  'reward_grants',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull().references(() => customers.id),
    milestoneId: text('milestone_id').notNull().references(() => milestones.id),
    badge: text('badge').notNull(),
    streakDays: integer('streak_days').notNull(),
    rewardKind: text('reward_kind').notNull(),
    value: integer('value').notNull(),
    productName: text('product_name'),
    grantedAt: ts('granted_at').notNull(),
  },
  (t) => [uniqueIndex('reward_grants_customer_milestone_uq').on(t.customerId, t.milestoneId)],
);

export const referrals = pgTable(
  'referrals',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    referrerId: text('referrer_id').notNull().references(() => customers.id),
    refereeId: text('referee_id').notNull().references(() => customers.id),
    status: text('status').notNull().default('pending'),
    blockReason: text('block_reason'),
    createdAt: ts('created_at').notNull(),
    creditedAt: ts('credited_at'),
  },
  (t) => [uniqueIndex('referrals_referee_uq').on(t.refereeId)],
);

export const scratchCards = pgTable(
  'scratch_cards',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull().references(() => customers.id),
    paymentId: text('payment_id').notNull(),
    prize: text('prize').notNull(),
    amount: integer('amount').notNull(),
    scratched: boolean('scratched').notNull().default(false),
    scratchedAt: ts('scratched_at'),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [uniqueIndex('scratch_cards_payment_uq').on(t.paymentId)],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    at: ts('at').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    actorName: text('actor_name').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    entityLabel: text('entity_label').notNull(),
    summary: text('summary').notNull(),
    changes: jsonb('changes').$type<{ field: string; from: unknown; to: unknown }[]>(),
  },
  (t) => [index('audit_events_at_idx').on(t.at), index('audit_events_entity_idx').on(t.entityType, t.entityId)],
);
