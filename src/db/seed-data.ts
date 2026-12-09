/**
 * Demo data. DUMMY ONLY: fake names, 900000xxxx phones, made-up addresses in Worli / Prabhadevi / Lower Parel.
 *
 * Instead of writing history rows by hand, the seed replays the last 60 days through the real services
 * with a fake clock: each evening the cutoff locks the next day's orders, each morning the riders mark
 * stops (some offline, a few late), wallets are recharged through the Razorpay crediting path and charged
 * on delivery. Streaks, milestone rewards, referrals and scratch cards therefore come out of the same code
 * the API runs.
 */
import bcrypt from 'bcryptjs';
import type { Config } from '../config.js';
import type { Actor, Ctx } from '../context.js';
import { FakeClock } from '../lib/clock.js';
import { newId } from '../lib/ids.js';
import { addDays, istDate, istInstant } from '../lib/time.js';
import { resolveComplaint } from '../modules/complaints/service.js';
import { createReferral } from '../modules/loyalty/service.js';
import { rechargeBonus } from '../modules/offers/service.js';
import { ensureLocks } from '../modules/orders/locks.js';
import { creditPayment } from '../modules/payments/service.js';
import type { RazorpayGateway } from '../modules/payments/razorpay.js';
import { processAction } from '../modules/riders/sync.js';
import { saveGrowthSettings, saveSettings, DEFAULT_SETTINGS } from '../modules/settings/store.js';
import type { FrequencyJson, OfferDoc } from './models.js';
import type { Mongo } from './mongo.js';

export const SEED_ADMIN = { email: 'admin@milkofresh.test', password: 'admin123', name: 'Ops Admin' };

/** Deterministic PRNG so every seed run produces the same data */
function prng(seed: number) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

const offlineGateway: RazorpayGateway = {
  keyId: null,
  keySecret: null,
  webhookSecret: null,
  createOrder: async () => {
    throw new Error('not used by the seed');
  },
  fetchPayment: async () => null,
};

/** Insert plain objects that use `id`, stored as `_id` */
async function ins(model: { insertMany: (docs: object[]) => Promise<unknown> }, rows: ({ id?: string | null } & Record<string, unknown>)[]) {
  await model.insertMany(rows.map(({ id, ...r }) => ({ _id: id, ...r })));
}

export async function seedDemo(mongo: Mongo, config: Config, realNow: Date, log: (m: string) => void = () => {}) {
  const db = mongo.models;
  const rand = prng(42);
  const pick = <T,>(arr: T[]) => arr[Math.floor(rand() * arr.length)];
  const clock = new FakeClock(realNow);
  const ctx: Ctx = { db, mongo, clock, config, razorpay: offlineGateway, random: rand };
  const today = istDate(realNow);
  const at = (date: string, hhmm: string) => istInstant(date, hhmm);
  const start = addDays(today, -60);

  // ---------- Admin, settings, growth ----------
  await ins(db.Admin, [{ id: newId(), name: SEED_ADMIN.name, email: SEED_ADMIN.email, passwordHash: await bcrypt.hash(SEED_ADMIN.password, 10), createdAt: at(addDays(today, -90), '09:00') }]);
  await saveSettings(
    db,
    {
      ...DEFAULT_SETTINGS,
      festivals: [
        { date: addDays(today, 6), name: 'Local festival (demo)', upliftPct: 25 },
        { date: addDays(today, 20), name: 'Society event (demo)', upliftPct: -10 },
      ],
    },
    at(addDays(today, -90), '09:00'),
  );
  await saveGrowthSettings(
    db,
    {
      referral: { enabled: true, referrerCredit: 10000, refereeCredit: 5000, maxPerReferrer: 5 },
      levels: [
        { id: newId(), name: 'Silver', minTenureDays: 14, minStreakDays: 7, cashbackPct: 1, perks: '1% cashback on recharges' },
        { id: newId(), name: 'Gold', minTenureDays: 45, minStreakDays: 30, cashbackPct: 2, perks: '2% cashback and a free curd every month' },
      ],
      scratchCard: {
        enabled: true,
        minRecharge: 200000,
        monthlyBudget: 300000,
        prizes: [
          { label: '₹10 cashback', amount: 1000, weight: 5 },
          { label: '₹25 cashback', amount: 2500, weight: 3 },
          { label: '₹50 cashback', amount: 5000, weight: 1 },
          { label: 'Better luck next time', amount: 0, weight: 4 },
        ],
      },
    },
    at(addDays(today, -90), '09:00'),
  );

  // ---------- Products ----------
  const productSpec = [
    ['A2 Desi Cow Milk', 'milk', '1 L', 6000, true, true],
    ['A2 Desi Cow Milk', 'milk', '500 ml', 3500, true, true],
    ['A2 Buffalo Milk', 'milk', '500 ml', 4500, true, true],
    ['Fresh Curd', 'curd', '400 g', 6000, true, false],
    ['A2 Buffalo Paneer', 'paneer', '200 g', 15000, true, false],
    ['A2 Bilona Desi Ghee', 'ghee', '400 ml', 84000, true, false],
    ['A2 Bilona White Butter', 'butter', '100 g', 15000, true, false],
    ['Toned Milk', 'milk', '500 ml', 3000, false, true],
  ] as const;
  const prods = productSpec.map(([name, category, unit, price, isActive, returnableBottle], i) => ({
    id: newId(),
    name,
    category,
    unit,
    price,
    isActive,
    returnableBottle,
    createdAt: at(addDays(today, -90), `10:${String(i).padStart(2, '0')}`),
  }));
  await ins(db.Product, prods);
  const [milk1L, milkHalf, buffalo, curd, paneer, , butter] = prods;

  // ---------- Riders ----------
  const riderRows = [
    { id: newId(), name: 'Ravi Kumar', phone: '9000000201', routeName: 'Worli Sea Face', isActive: true, createdAt: at(addDays(today, -90), '09:00') },
    { id: newId(), name: 'Suresh Gowda', phone: '9000000202', routeName: 'Prabhadevi – Lower Parel', isActive: true, createdAt: at(addDays(today, -90), '09:05') },
  ];
  await ins(db.Rider, riderRows);
  const skewOf = [90, -45]; // phone clocks: rider 1 runs 90 s fast, rider 2 45 s slow

  // ---------- Customers ----------
  const FIRST = ['Aarav', 'Diya', 'Ishaan', 'Kavya', 'Rohan', 'Ananya', 'Vikram', 'Meera', 'Arjun', 'Priya', 'Karthik', 'Sneha', 'Nikhil', 'Pooja', 'Rahul', 'Lakshmi', 'Aditya', 'Neha', 'Sanjay', 'Divya'];
  const LAST = ['Sharma', 'Rao', 'Iyer', 'Reddy', 'Nair', 'Menon', 'Gupta', 'Shetty', 'Patil', 'Hegde'];
  const BUILDINGS = ['Sea Breeze CHS', 'Shanti Kunj', 'Orchid Heights', 'Sagar Darshan', 'Palm Court', 'Silver Oak Apts', 'Gulmohar Towers'];
  const INSTR = ['Ring the bell', 'Leave at the door', 'Hang the bag on the gate', 'Do not ring, baby sleeping', 'Hand to security', 'Leave in the milk box'];
  const custs = FIRST.map((first, i) => {
    const riderIdx = i < 10 ? 0 : i < 18 ? 1 : -1; // last two are new and not on a route yet
    const area = riderIdx === 0 ? 'Worli' : i % 2 ? 'Prabhadevi' : 'Lower Parel';
    const startOffset = i >= 18 ? -1 : -60 + (i % 5) * 8; // plans started 60 to 28 days ago
    return {
      id: newId(),
      name: `${first} ${pick(LAST)}`,
      phone: `90000001${String(i + 1).padStart(2, '0')}`,
      address: `Flat ${100 + Math.floor(rand() * 1100)}, ${pick(BUILDINGS)}, ${area}, Mumbai`,
      area,
      lat: 19.0 + rand() * 0.02,
      lng: 72.81 + rand() * 0.02,
      deliveryInstructions: pick(INSTR),
      paymentMode: i === 5 ? 'cod' : 'wallet',
      referralCode: `${first.toUpperCase().slice(0, 4)}${1000 + i * 37}`,
      riderId: riderIdx >= 0 ? riderRows[riderIdx].id : null,
      routeSequence: riderIdx === 0 ? i + 1 : riderIdx === 1 ? i - 9 : null,
      walletBalance: 0,
      bottlesDue: 0,
      createdAt: at(addDays(today, startOffset - 1), '18:00'),
      startOffset,
    };
  });
  // Referral pairs share a different building; one blocked pair shares the address
  custs[13].address = custs[12].address; // same address -> blocked referral
  await ins(db.Customer, custs.map(({ startOffset: _s, ...c }) => c));
  await createReferral(db, custs[4].createdAt, custs[4].id, custs[0].referralCode);
  await createReferral(db, custs[9].createdAt, custs[9].id, custs[1].referralCode);
  await createReferral(db, custs[13].createdAt, custs[13].id, custs[12].referralCode);
  await createReferral(db, custs[19].createdAt, custs[19].id, custs[2].referralCode);

  // ---------- Offers ----------
  const offerRows = [
    { id: newId(), code: 'TRY3', title: '3 days of milk for ₹99', description: 'New customers try 3 days of 500 ml A2 milk for ₹99 in total (₹33 a day).', type: 'trial_price', value: 3300, trialDays: 3, eligibility: 'new_customers', startDate: addDays(today, -75), endDate: addDays(today, 60), usageLimitPerCustomer: 1, isActive: true, createdAt: at(addDays(today, -75), '10:00') },
    { id: newId(), code: 'RECHARGE2K', title: '₹100 bonus on ₹2,000', description: 'Recharge ₹2,000 or more and get ₹100 extra in your wallet.', type: 'recharge_bonus', value: 10000, minRecharge: 200000, eligibility: 'all_customers', startDate: addDays(today, -45), endDate: addDays(today, 30), usageLimitPerCustomer: 3, isActive: true, createdAt: at(addDays(today, -45), '10:00') },
    { id: newId(), code: 'MONTH10', title: '10% off a 1 month plan', description: '10% extra wallet credit when you prepay ₹1,800 or more, up to ₹200.', type: 'percent_off_recharge', value: 10, minRecharge: 180000, maxDiscount: 20000, eligibility: 'all_customers', startDate: addDays(today, 7), endDate: addDays(today, 37), usageLimitPerCustomer: 1, isActive: true, createdAt: at(addDays(today, -2), '10:00') },
  ];
  await ins(db.Offer, offerRows);

  // ---------- Milestones ----------
  await ins(db.Milestone, [
    { id: newId(), streakDays: 7, badge: 'Week Warrior', rewardKind: 'wallet_credit', rewardAmount: 2000, isActive: true },
    { id: newId(), streakDays: 30, badge: 'Monthly Regular', rewardKind: 'free_addon', rewardAmount: 0, rewardProductId: curd.id, rewardQty: 1, isActive: true },
    { id: newId(), streakDays: 100, badge: 'Century Club', rewardKind: 'wallet_credit', rewardAmount: 20000, isActive: true },
  ]);

  // ---------- Subscriptions ----------
  const freqs: FrequencyJson[] = [{ type: 'daily' }, { type: 'daily' }, { type: 'daily' }, { type: 'alternate' }, { type: 'weekdays', days: [1, 3, 5] }];
  const subs: { id: string; customerId: string; productId: string; quantity: number; frequency: FrequencyJson; startDate: string; status: string; trialOfferId?: string | null; trialPrice?: number | null; trialUntil?: string | null; createdAt: Date }[] = [];
  const trialRedemptions: { id: string; offerId: string; customerId: string; discount: number; subscriptionId: string; createdAt: Date }[] = [];
  custs.slice(0, 18).forEach((c, i) => {
    const product = [milk1L, milkHalf, buffalo][i % 3];
    const startDate = addDays(today, c.startOffset);
    // TRY3 trial (500 ml milk at ₹33 for the first 3 days) for a few customers
    const trial = product === milkHalf && i < 8 ? { offerId: offerRows[0].id, price: 3300, until: addDays(startDate, 2) } : null;
    subs.push({
      id: newId(),
      customerId: c.id,
      productId: product.id,
      quantity: i % 4 === 0 ? 2 : 1,
      frequency: freqs[i % freqs.length],
      startDate,
      status: 'active',
      trialOfferId: trial?.offerId ?? null,
      trialPrice: trial?.price ?? null,
      trialUntil: trial?.until ?? null,
      createdAt: c.createdAt,
    });
    if (trial)
      trialRedemptions.push({ id: newId(), offerId: trial.offerId, customerId: c.id, discount: (product.price - 3300) * (i % 4 === 0 ? 2 : 1) * 3, subscriptionId: subs[subs.length - 1].id, createdAt: c.createdAt });
    if (i % 3 === 0)
      subs.push({ id: newId(), customerId: c.id, productId: curd.id, quantity: 1, frequency: { type: 'daily' }, startDate: addDays(startDate, 10), status: 'active', createdAt: c.createdAt });
  });
  await ins(db.Subscription, subs);
  if (trialRedemptions.length) await ins(db.OfferRedemption, trialRedemptions);
  // Vacation pause in the past for one customer
  const pastPause = subs.find((s) => s.customerId === custs[9].id)!;
  await db.Subscription.updateOne({ _id: pastPause.id }, { $set: { pauseFrom: addDays(today, -25), pauseTo: addDays(today, -21) } });

  // ---------- Replay 60 days ----------
  const admin: Actor = { type: 'admin', id: 'seed', name: SEED_ADMIN.name };
  const lowBalance = new Set([custs[2].id, custs[11].id]);
  let payNo = 0;
  const balanceOf = async (id: string) => (await db.Customer.findById(id, { walletBalance: 1 }).lean())!.walletBalance;
  const recharge = async (customerId: string, when: Date, amount: number) => {
    payNo++;
    const failed = rand() < 0.08;
    const r = rand();
    const method = r < 0.7 ? 'upi' : r < 0.95 ? 'card' : 'netbanking';
    let bonus: { offer: OfferDoc; bonus: number } | null = null;
    if (amount >= 200000) {
      try {
        bonus = await rechargeBonus(db, when, customerId, 'RECHARGE2K', amount);
      } catch {
        bonus = null;
      }
    }
    const orderId = `order_TEST${String(payNo).padStart(6, '0')}`;
    await ins(db.Payment, [{ id: newId(), razorpayOrderId: orderId, customerId, amount, bonus: bonus?.bonus ?? 0, offerId: bonus?.offer._id ?? null, offerCode: bonus?.offer.code ?? null, method, status: failed ? 'failed' : 'pending', createdAt: when }]);
    if (failed) return;
    clock.set(new Date(when.getTime() + 60_000));
    await creditPayment(ctx, orderId, `pay_TEST${String(payNo).padStart(6, '0')}`, rand() < 0.85 ? 'signature' : 'webhook', method);
  };

  for (let k = -60; k <= 0; k++) {
    const date = addDays(today, k);
    const eve = addDays(date, -1);
    // Evening before: recharges, a few late add-ons and skips, then the cutoff locks the day
    for (const [i, c] of custs.entries()) {
      if (i >= 18 || c.paymentMode === 'cod' || c.startOffset > k) continue;
      if (lowBalance.has(c.id) && k > -12) continue;
      const daily = subs.filter((s) => s.customerId === c.id).reduce((s, x) => s + prods.find((p) => p.id === x.productId)!.price * (x.quantity ?? 1), 0);
      if ((await balanceOf(c.id)) < daily * 3) await recharge(c.id, at(eve, `${18 + Math.floor(rand() * 3)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}`), pick([100000, 200000, 200000, 300000]));
    }
    for (const c of custs.slice(0, 18)) {
      if (c.startOffset > k) continue;
      const r = rand();
      if (r < 0.04)
        await ins(db.AddOn, [{ id: newId(), customerId: c.id, productId: pick([curd, paneer, butter, milkHalf]).id, qty: 1, date, source: 'customer', createdAt: at(eve, `${17 + Math.floor(rand() * 3)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}`) }]);
      else if (r < 0.06) {
        const s = subs.find((x) => x.customerId === c.id)!;
        if (!(await db.Skip.exists({ subscriptionId: s.id, date })))
          await ins(db.Skip, [{ id: newId(), subscriptionId: s.id, date, createdBy: 'customer', createdAt: at(eve, `${17 + Math.floor(rand() * 3)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}`) }]);
      }
    }
    clock.set(at(eve, '20:00'));
    await ensureLocks(ctx);

    // Morning: riders mark stops in route order
    const todays = await db.Order.find({ date }).lean();
    for (const o of todays.sort((a, b) => a.routeSequence - b.routeSequence)) {
      const ri = riderRows.findIndex((r) => r.id === o.riderId);
      const eta = new Date(at(date, '05:00').getTime() + o.routeSequence * 9 * 60_000 + Math.floor(rand() * 4) * 60_000);
      const isToday = k === 0;
      if (isToday && (eta > realNow || o.customerId === custs[16].id)) continue; // still on the way (one stop is left for the lockout)
      const roll = rand();
      const notDelivered = roll < 0.035 || (isToday && (o.customerId === custs[4].id || o.customerId === custs[13].id));
      const offline = !notDelivered && roll > 0.94;
      const lateBeyondGrace = offline && roll > 0.995;
      const skew = skewOf[ri] ?? 0;
      const c = custs.find((x) => x.id === o.customerId)!;
      const action = {
        actionId: newId(),
        orderId: o._id,
        action: notDelivered ? 'not_delivered' : 'delivered',
        ...(notDelivered ? { reason: pick(['customer_unavailable', 'gate_locked', 'address_not_found']) } : {}),
        ...(notDelivered ? {} : { bottlesCollected: Math.max(0, o.bottlesDue - (rand() < 0.15 ? 1 : 0)) }),
        ...(o.paymentMode === 'cod' && !notDelivered ? { cashCollected: o.amount } : {}),
        deviceTime: new Date(eta.getTime() + skew * 1000).toISOString(),
        proof: rand() < 0.7 ? { kind: 'gps', lat: c.lat, lng: c.lng, accuracyM: 5 + Math.floor(rand() * 20) } : { kind: 'photo', photoUrl: 'https://placehold.co/320x240?text=Proof+of+delivery' },
      };
      const receivedAt = offline ? new Date(eta.getTime() + (lateBeyondGrace ? 75 : 10 + Math.floor(rand() * 40)) * 60_000) : new Date(eta.getTime() + 2_000);
      if (receivedAt > realNow) continue;
      clock.set(receivedAt);
      await processAction(ctx, o.riderId!, action, { skewSeconds: skew, viaSync: offline });
      if (offline && rand() < 0.5) {
        // the phone retried the same queued action: recorded as a duplicate, nothing changes
        clock.advance(5_000);
        await processAction(ctx, o.riderId!, action, { skewSeconds: skew, viaSync: true });
      }
    }
  }

  // ---------- Upcoming changes (tomorrow) ----------
  clock.set(realNow);
  const tomorrow = addDays(today, 1);
  const vac = subs.find((s) => s.customerId === custs[6].id)!;
  await db.Subscription.updateOne({ _id: vac.id }, { $set: { pauseFrom: tomorrow, pauseTo: addDays(today, 4) } });
  const skipSub = subs.find((s) => s.customerId === custs[3].id)!.id;
  if (!(await db.Skip.exists({ subscriptionId: skipSub, date: tomorrow }))) await ins(db.Skip, [{ id: newId(), subscriptionId: skipSub, date: tomorrow, createdBy: 'customer', createdAt: realNow }]);
  await ins(db.AddOn, [
    { id: newId(), customerId: custs[0].id, productId: curd.id, qty: 1, date: tomorrow, source: 'customer', createdAt: realNow },
    { id: newId(), customerId: custs[11].id, productId: paneer.id, qty: 1, date: tomorrow, source: 'customer', createdAt: realNow },
    { id: newId(), customerId: custs[14].id, productId: butter.id, qty: 2, date: tomorrow, source: 'customer', createdAt: realNow },
  ]);
  // New customers: one recharged, nothing delivered yet
  await recharge(custs[18].id, at(addDays(today, -1), '19:30'), 100000);
  clock.set(realNow);
  await ensureLocks(ctx);

  // ---------- Complaints ----------
  const orderOf = async (cIdx: number, k: number) =>
    db.Order.findOne({ customerId: custs[cIdx].id, date: addDays(today, k) }).lean();
  const complaintSpec: [number, number, string, string, string | null][] = [
    [2, -1, 'spoilt', 'Milk smelled sour when boiled.', 'https://placehold.co/400x300?text=Spoilt+milk'],
    [10, -1, 'leaked', 'Packet was leaking, half the milk lost.', 'https://placehold.co/400x300?text=Leaked+packet'],
    [5, -2, 'missed', 'Not delivered but app shows delivered.', null],
    [8, -4, 'spoilt', 'Curd was too sour.', null],
  ];
  const created: string[] = [];
  for (const [ci, k, type, description, photoUrl] of complaintSpec) {
    const o = (await orderOf(ci, k)) ?? (await orderOf(ci, k - 1)) ?? (await orderOf(ci, k - 2));
    if (!o) continue;
    const id = newId();
    await ins(db.Complaint, [{ id, customerId: o.customerId, orderId: o._id, deliveryDate: o.date, type, description, photoUrl, createdAt: at(addDays(o.date, 0), '08:10') }]);
    created.push(id);
  }
  if (created[3]) {
    clock.set(at(addDays(today, -3), '11:00'));
    await resolveComplaint(ctx, created[3], { action: 'refund', note: 'Refunded the curd to the wallet.', refundAmount: 5000 }, 'seed-refund-1', admin);
  }
  clock.set(realNow);

  const orderCount = await db.Order.countDocuments();
  const evCount = await db.RiderSyncEvent.countDocuments();
  log(`Seeded ${prods.length} products, ${riderRows.length} riders, ${custs.length} customers, ${subs.length} subscriptions, ${orderCount} orders, ${payNo} payments, ${evCount} rider sync events`);
}
