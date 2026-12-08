import { eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Ctx } from '../src/context.js';
import { openDb, type DbHandle } from '../src/db/client.js';
import * as t from '../src/db/schema.js';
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
  milk: typeof t.products.$inferSelect;
  curd: typeof t.products.$inferSelect;
  alice: typeof t.customers.$inferSelect;
  bob: typeof t.customers.$inferSelect;
  aliceSub: typeof t.subscriptions.$inferSelect;
  bobSub: typeof t.subscriptions.$inferSelect;
}

/** Small world: 1 rider, 2 customers on his route (Alice prepaid wallet, Bob COD), daily milk since 30 days */
async function fixture(h: DbHandle, now: Date): Promise<Fixture> {
  const db = h.db;
  const adminId = 'admin-1';
  await db.insert(t.admins).values({ id: adminId, name: 'Test Admin', email: 'admin@milkofresh.test', passwordHash: await bcrypt.hash('admin123', 4), createdAt: now });
  await saveSettings(db, DEFAULT_SETTINGS, now);
  await saveGrowthSettings(db, DEFAULT_GROWTH, now);
  const [milk, curd] = await db
    .insert(t.products)
    .values([
      { id: 'p-milk', name: 'A2 Milk', category: 'milk', unit: '500 ml', price: 3500, isActive: true, returnableBottle: true, createdAt: now },
      { id: 'p-curd', name: 'Curd', category: 'curd', unit: '400 g', price: 6000, isActive: true, returnableBottle: false, createdAt: now },
    ])
    .returning();
  await db.insert(t.riders).values({ id: 'r-1', name: 'Test Rider', phone: '9000000201', routeName: 'Worli', createdAt: now });
  const [alice, bob] = await db
    .insert(t.customers)
    .values([
      { id: 'c-alice', name: 'Alice Test', phone: '9000000101', address: 'Flat 1, Test CHS, Worli', area: 'Worli', walletBalance: 0, referralCode: 'ALIC1001', riderId: 'r-1', routeSequence: 1, createdAt: now },
      { id: 'c-bob', name: 'Bob Test', phone: '9000000102', address: 'Flat 2, Test CHS, Worli', area: 'Worli', paymentMode: 'cod', referralCode: 'BOBT1002', riderId: 'r-1', routeSequence: 2, createdAt: now },
    ])
    .returning();
  const [aliceSub, bobSub] = await db
    .insert(t.subscriptions)
    .values([
      { id: 's-alice', customerId: alice.id, productId: milk.id, quantity: 1, frequency: { type: 'daily' }, startDate: '2026-11-01', createdAt: now },
      { id: 's-bob', customerId: bob.id, productId: milk.id, quantity: 2, frequency: { type: 'daily' }, startDate: '2026-11-01', createdAt: now },
    ])
    .returning();
  // Give Alice ₹500 through the ledger so balance == sum(ledger)
  await db.insert(t.walletEntries).values({ id: 'w-open', customerId: alice.id, type: 'recharge', amount: 50000, balanceAfter: 50000, description: 'Opening balance', createdBy: 'customer', idempotencyKey: 'test:opening', createdAt: now });
  await db.update(t.customers).set({ walletBalance: 50000 }).where(eq(t.customers.id, alice.id));
  alice.walletBalance = 50000;
  return { adminId, riderId: 'r-1', milk, curd, alice, bob, aliceSub, bobSub };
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

export async function setup(start: Date, opts: { razorpay?: ReturnType<typeof fakeRazorpay> } = {}): Promise<TestEnv> {
  const handle = await openDb({ memory: true });
  const clock = new FakeClock(start);
  const razorpay = opts.razorpay ?? fakeRazorpay();
  const config = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'test-secret' });
  let seed = 7;
  const ctx: Ctx = { db: handle.db, clock, config, razorpay, random: () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646 };
  const fx = await fixture(handle, clock.now());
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
      await handle.close();
    },
    adminToken: async () => (await req('POST', '/api/admin/auth/login', { body: { email: 'admin@milkofresh.test', password: 'admin123' } })).body.token,
    riderToken: async () => (await req('POST', '/api/rider/auth/otp/verify', { body: { phone: '9000000201', otp: '123456' } })).body.token,
    customerToken: async (phone = '9000000101') => (await req('POST', '/api/app/auth/otp/verify', { body: { phone, otp: '123456' } })).body.token,
  };
}
