import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { auditEvents, customers, walletEntries } from '../src/db/schema.js';
import { ist, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

describe('admin auth', () => {
  it('logs in with the seeded admin and protects endpoints', async () => {
    env = await setup(ist(TODAY, '10:00'));
    expect((await env.req('GET', '/api/admin/dashboard')).status).toBe(401);
    const bad = await env.req('POST', '/api/admin/auth/login', { body: { email: 'admin@milkofresh.test', password: 'nope' } });
    expect(bad.body).toEqual({ status: 401, code: 'invalid_credentials', message: 'Wrong email or password' });
    const token = await env.adminToken();
    expect((await env.req('GET', '/api/admin/auth/me', { token })).body).toMatchObject({ email: 'admin@milkofresh.test' });
    // A rider token cannot call admin endpoints
    expect((await env.req('GET', '/api/admin/dashboard', { token: await env.riderToken() })).status).toBe(403);
  });
});

describe('settings validation', () => {
  it.each([
    [{ orderCutoffTime: '8pm' }, 'orderCutoffTime must be HH:mm'],
    [{ riderLockoutTime: '24:00' }, 'riderLockoutTime must be HH:mm'],
    [{ deliveryWindowStart: '07:00' }, 'Rider lockout must be after the delivery window starts'],
    [{ orderCutoffTime: '06:00' }, 'Order cutoff must be later in the day than the rider lockout'],
    [{ offlineSyncGraceMinutes: -1 }, 'offlineSyncGraceMinutes'],
    [{ festivals: [{ date: '2026-12-25', name: '', upliftPct: 10 }] }, 'festival name is required'],
  ])('rejects %j', async (body, message) => {
    env = await setup(ist(TODAY, '10:00'));
    const r = await env.req('PUT', '/api/admin/settings', { token: await env.adminToken(), body });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation_error');
    expect(r.body.message).toContain(message);
  });

  it('saves a valid change and audits it field by field', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const token = await env.adminToken();
    const r = await env.req('PUT', '/api/admin/settings', { token, body: { orderCutoffTime: '21:30', offlineSyncGraceMinutes: 15 } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ orderCutoffTime: '21:30', offlineSyncGraceMinutes: 15, timezone: 'Asia/Kolkata', riderLockoutTime: '07:00' });
    const audit = await env.req('GET', '/api/admin/audit?entityType=settings', { token });
    expect(audit.body[0]).toMatchObject({ action: 'settings.update', actor: { type: 'admin', name: 'Test Admin' } });
    expect(audit.body[0].changes).toEqual([
      { field: 'orderCutoffTime', from: '20:00', to: '21:30' },
      { field: 'offlineSyncGraceMinutes', from: 30, to: 15 },
    ]);
  });
});

describe('manual wallet adjustment', () => {
  it('is idempotent on the key and audited', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const token = await env.adminToken();
    const body = { direction: 'credit', amount: 2500, reason: 'Goodwill', idempotencyKey: 'adj-1' };
    const a = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/wallet/adjustments`, { token, body, headers: { 'idempotency-key': 'adj-1' } });
    const b = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/wallet/adjustments`, { token, body, headers: { 'idempotency-key': 'adj-1' } });
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(a.body).toMatchObject({ type: 'credit', amount: 2500, balanceAfter: 52500, reason: 'Goodwill', createdBy: 'admin' });
    const [c] = await env.ctx.db.select().from(customers).where(eq(customers.id, env.fx.alice.id));
    expect(c.walletBalance).toBe(52500);
    const ledger = await env.ctx.db.select().from(walletEntries).where(eq(walletEntries.customerId, env.fx.alice.id));
    expect(ledger.reduce((s, e) => s + e.amount, 0)).toBe(c.walletBalance); // balance == sum(ledger)
    expect(await env.ctx.db.select().from(auditEvents).where(eq(auditEvents.action, 'wallet.adjust'))).toHaveLength(1);
  });

  it('refuses a debit larger than the balance and a missing reason', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const token = await env.adminToken();
    const debit = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/wallet/adjustments`, { token, body: { direction: 'debit', amount: 999999, reason: 'x', idempotencyKey: 'adj-2' } });
    expect(debit.status).toBe(400);
    const noReason = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/wallet/adjustments`, { token, body: { direction: 'credit', amount: 100, reason: '', idempotencyKey: 'adj-3' } });
    expect(noReason.body.message).toContain('A reason is required');
  });
});

describe('contract shapes', () => {
  it('dashboard, customers and today status look like the admin types', async () => {
    env = await setup(ist(TODAY, '06:30'));
    const token = await env.adminToken();
    const dash = await env.req('GET', '/api/admin/dashboard', { token });
    expect(Object.keys(dash.body).sort()).toEqual(
      ['activeSubscribers', 'cutoffAt', 'demandLocked', 'lowBalanceCustomers', 'onTimeDeliveryRate', 'openComplaints', 'today', 'todayDelivered', 'todayPlanned', 'todayRevenue', 'tomorrowOrders'].sort(),
    );
    expect(dash.body).toMatchObject({ today: TODAY, todayPlanned: 2, demandLocked: false, cutoffAt: '2026-12-08T20:00:00+05:30' });
    const list = await env.req('GET', '/api/admin/customers?search=alice', { token });
    expect(list.body).toMatchObject({ total: 1, page: 1, pageSize: 50 });
    expect(list.body.items[0]).toMatchObject({ name: 'Alice Test', walletBalance: 50000, paymentMode: 'wallet', dailySubscriptionCost: 3500, riderName: 'Test Rider', subscriptions: [{ status: 'active', frequency: { type: 'daily' } }] });
    const today = await env.req('GET', '/api/admin/deliveries/today', { token });
    expect(today.body).toMatchObject({ date: TODAY, locked: false, lockoutAt: '2026-12-08T07:00:00+05:30', routes: [{ total: 2, pending: 2, delivered: 0 }] });
    const orders = await env.req('GET', `/api/admin/customers/${env.fx.alice.id}/orders`, { token });
    expect(orders.body.map((o: { status: string }) => o.status).slice(0, 3)).toEqual(['scheduled', 'scheduled', 'pending']);
  });
});
