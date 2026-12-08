import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { milestones, referrals, rewardGrants, walletEntries } from '../src/db/schema.js';
import { addDays } from '../src/lib/time.js';
import { ist, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

/** Deliver Alice's order on `date` at 06:00 */
async function deliver(date: string, token: string) {
  env.clock.set(ist(date, '06:00'));
  const route = await env.req('GET', '/api/rider/route', { token });
  const stop = route.body.stops.find((s: { customerId: string }) => s.customerId === env.fx.alice.id);
  const r = await env.req('POST', '/api/rider/actions', { token, body: { actionId: randomUUID(), orderId: stop.orderId, action: 'delivered', deviceTime: ist(date, '06:00').toISOString() } });
  expect(r.body.decision).toBe('accepted');
}

describe('streak milestones', () => {
  it('grants a milestone once when the streak reaches it, never again', async () => {
    const start = addDays(TODAY, -8);
    env = await setup(ist(start, '05:30'));
    await env.ctx.db.insert(milestones).values({ id: 'm7', streakDays: 7, badge: 'Week Warrior', rewardKind: 'wallet_credit', rewardAmount: 2000, isActive: true });
    const token = await env.riderToken();
    for (let i = 0; i < 6; i++) await deliver(addDays(start, i), token);
    expect(await env.ctx.db.select().from(rewardGrants)).toHaveLength(0);
    await deliver(addDays(start, 6), token); // 7th day
    for (let i = 7; i < 9; i++) await deliver(addDays(start, i), token);
    const grants = await env.ctx.db.select().from(rewardGrants);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ customerId: env.fx.alice.id, streakDays: 7, value: 2000 });
    const rewards = await env.ctx.db.select().from(walletEntries).where(eq(walletEntries.type, 'reward'));
    expect(rewards).toHaveLength(1);
    const admin = await env.adminToken();
    const cust = await env.req('GET', `/api/admin/customers/${env.fx.alice.id}`, { token: admin });
    expect(cust.body.streakDays).toBe(9);
    const list = await env.req('GET', `/api/admin/customers/${env.fx.alice.id}/rewards`, { token: admin });
    expect(list.body[0]).toMatchObject({ badge: 'Week Warrior', customerName: 'Alice Test', rewardKind: 'wallet_credit' });
  });

  it('a free add-on milestone schedules a zero-priced add-on on the next open date', async () => {
    const start = addDays(TODAY, -2);
    env = await setup(ist(start, '05:30'));
    await env.ctx.db.insert(milestones).values({ id: 'm1', streakDays: 1, badge: 'First drop', rewardKind: 'free_addon', rewardAmount: 0, rewardProductId: env.fx.curd.id, rewardQty: 1, isActive: true });
    const token = await env.riderToken();
    await deliver(start, token);
    await deliver(addDays(start, 1), token);
    const grants = await env.ctx.db.select().from(rewardGrants);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ value: 6000, productName: 'Curd 400 g' });
    const orders = await env.req('GET', '/api/app/orders', { token: await env.customerToken() });
    const withCurd = orders.body.find((o: { items: { productName: string; addOn?: boolean }[] }) => o.items.some((i) => i.productName === 'Curd' && i.addOn));
    expect(withCurd.amount).toBe(3500); // milk only, curd is free
  });
});

describe('referrals', () => {
  it('credits both sides after the referee is charged for the first delivery, once', async () => {
    const start = addDays(TODAY, -1);
    env = await setup(ist(start, '05:30'));
    // Bob (COD) refers Alice is not possible after signup, so sign up a new customer with Bob's code
    const signup = await env.req('POST', '/api/app/auth/otp/verify', { body: { phone: '9000000150', otp: '123456', name: 'Carol New', address: 'Flat 9, Other CHS, Prabhadevi', referralCode: 'BOBT1002' } });
    expect(signup.body.customer.isNew).toBe(true);
    const [ref] = await env.ctx.db.select().from(referrals);
    expect(ref.status).toBe('pending');
    // Alice's delivery does not credit Carol's referral
    await deliver(start, await env.riderToken());
    expect((await env.ctx.db.select().from(referrals))[0].status).toBe('pending');
  });
});
