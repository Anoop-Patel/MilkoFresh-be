import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { inject } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Ctx } from '../src/context.js';
import type { CustomerDoc, Models, ProductDoc, SubscriptionDoc } from '../src/db/models.js';
import { connectMongo, type Mongo } from '../src/db/mongo.js';
import { FakeClock } from '../src/lib/clock.js';
import { istInstant } from '../src/lib/time.js';
import type { RazorpayGateway } from '../src/modules/payments/razorpay.js';
import { DEFAULT_GROWTH, DEFAULT_SETTINGS, saveGrowthSettings, saveSettings } from '../src/modules/settings/store.js';

export const TODAY = '2026-12-08';
export const ist = (date: string, hhmm: string) => istInstant(date, hhmm);

export const RZP = { keyId: 'rzp_test_fake', keySecret: 'test_key_secret', webhookSecret: 'test_webhook_secret' };

export function fakeRazorpay(keys: Partial<typeof RZP> | null = RZP): RazorpayGateway & { orders: number } {
  let n = 0;
  return {
    keyId: keys?.keyId ?? null,
    keySecret: keys?.keySecret ?? null,
    webhookSecret: keys?.webhookSecret ?? null,
    get orders() {
      return n;
    },
    async createOrder(amount) {
      n++;
      return { id: `order_FAKE${n}`, amount, currency: 'INR' };
    },
    async fetchPayment(id) {
      return { id, order_id: '', method: 'upi', status: 'captured', amount: 0 };
    },
  };
}

export interface Fixture {
  adminId: string;
  riderId: string;
  milk: ProductDoc;
  curd: ProductDoc;
  alice: CustomerDoc;
  bob: CustomerDoc;
  aliceSub: SubscriptionDoc;
  bobSub: SubscriptionDoc;
}

/** Small world: 1 rider, 2 customers on his route (Alice prepaid wallet, Bob COD), daily milk since November */
async function fixture(db: Models, now: Date): Promise<Fixture> {
  const adminId = 'admin-1';
  await db.Admin.create({ _id: adminId, name: 'Test Admin', email: 'admin@milkofresh.test', passwordHash: await bcrypt.hash('admin123', 4), createdAt: now });
  await saveSettings(db, DEFAULT_SETTINGS, now);
  await saveGrowthSettings(db, DEFAULT_GROWTH, now);
  await db.Product.insertMany([
    { _id: 'p-milk', name: 'A2 Milk', category: 'milk', unit: '500 ml', price: 3500, isActive: true, returnableBottle: true, createdAt: now },
    { _id: 'p-curd', name: 'Curd', category: 'curd', unit: '400 g', price: 6000, isActive: true, returnableBottle: false, createdAt: now },
  ]);
  await db.Rider.create({ _id: 'r-1', name: 'Test Rider', phone: '9000000201', routeName: 'Worli', createdAt: now });
  await db.Customer.insertMany([
    { _id: 'c-alice', name: 'Alice Test', phone: '9000000101', address: 'Flat 1, Test CHS, Worli', area: 'Worli', walletBalance: 50000, referralCode: 'ALIC1001', riderId: 'r-1', routeSequence: 1, createdAt: now },
    { _id: 'c-bob', name: 'Bob Test', phone: '9000000102', address: 'Flat 2, Test CHS, Worli', area: 'Worli', paymentMode: 'cod', referralCode: 'BOBT1002', riderId: 'r-1', routeSequence: 2, createdAt: now },
  ]);
  await db.Subscription.insertMany([
    { _id: 's-alice', customerId: 'c-alice', productId: 'p-milk', quantity: 1, frequency: { type: 'daily' }, startDate: '2026-11-01', createdAt: now },
    { _id: 's-bob', customerId: 'c-bob', productId: 'p-milk', quantity: 2, frequency: { type: 'daily' }, startDate: '2026-11-01', createdAt: now },
  ]);
  // Alice's ₹500 comes from the ledger so balance == sum(ledger)
  await db.WalletEntry.create({ _id: 'w-open', customerId: 'c-alice', type: 'recharge', amount: 50000, balanceAfter: 50000, description: 'Opening balance', createdBy: 'customer', idempotencyKey: 'test:opening', createdAt: now });
  const get = async <T,>(p: Promise<T | null>) => (await p)!;
  return {
    adminId,
    riderId: 'r-1',
    milk: await get(db.Product.findById('p-milk').lean()),
    curd: await get(db.Product.findById('p-curd').lean()),
    alice: await get(db.Customer.findById('c-alice').lean()),
    bob: await get(db.Customer.findById('c-bob').lean()),
    aliceSub: await get(db.Subscription.findById('s-alice').lean()),
    bobSub: await get(db.Subscription.findById('s-bob').lean()),
  };
}

export interface TestEnv {
  app: FastifyInstance;
  ctx: Ctx;
  clock: FakeClock;
  fx: Fixture;
  razorpay: ReturnType<typeof fakeRazorpay>;
  close: () => Promise<void>;
  req: <T = any>(method: string, url: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string> }) => Promise<{ status: number; body: T }>;
  adminToken: () => Promise<string>;
  riderToken: () => Promise<string>;
  customerToken: (phone?: string) => Promise<string>;
}

export async function setup(start: Date, opts: { razorpay?: ReturnType<typeof fakeRazorpay>; transactions?: boolean; rateLimit?: boolean } = {}): Promise<TestEnv> {
  const mongo: Mongo = await connectMongo(inject('mongoUri'), { dbName: `t_${randomUUID().slice(0, 12)}`, transactions: opts.transactions });
  const clock = new FakeClock(start);
  const razorpay = opts.razorpay ?? fakeRazorpay();
  const config = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'test-secret', MONGODB_URI: 'memory', RATE_LIMIT: opts.rateLimit ? 'true' : 'false' }, { secretFile: null });
  let seed = 7;
  const ctx: Ctx = { db: mongo.models, mongo, clock, config, razorpay, random: () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646 };
  const fx = await fixture(mongo.models, clock.now());
  const app = await buildApp(ctx);
  const req: TestEnv['req'] = async (method, url, o = {}) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers },
      payload: o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body),
    });
    let body: any = res.body;
    try {
      body = JSON.parse(res.body);
    } catch {
      /* text */
    }
    return { status: res.statusCode, body };
  };
  return {
    app,
    ctx,
    clock,
    fx,
    razorpay,
    req,
    close: async () => {
      await app.close();
      await mongo.conn.dropDatabase();
      await mongo.close();
    },
    adminToken: async () => (await req('POST', '/api/admin/auth/login', { body: { email: 'admin@milkofresh.test', password: 'admin123' } })).body.token,
    riderToken: async () => (await req('POST', '/api/rider/auth/otp/verify', { body: { phone: '9000000201', otp: '123456' } })).body.token,
    customerToken: async (phone = '9000000101') => (await req('POST', '/api/app/auth/otp/verify', { body: { phone, otp: '123456' } })).body.token,
  };
}
