import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { addOns, auditEvents, orderItems, orders } from '../src/db/schema.js';
import { ist, setup, TODAY, type TestEnv } from './helpers.js';

const TOMORROW = '2026-12-09';
const DAY_AFTER = '2026-12-10';
let env: TestEnv;
afterEach(async () => env?.close());

async function tomorrowQty(e: TestEnv, customerId: string) {
  const [o] = await e.ctx.db.select().from(orders).where(and(eq(orders.customerId, customerId), eq(orders.date, TOMORROW)));
  if (!o) return null;
  const items = await e.ctx.db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
  return items.reduce((s, i) => s + i.qty, 0);
}

describe('order cutoff (20:00 IST the evening before)', () => {
  it('at 19:59 a skip for tomorrow is accepted and the sheet is still open', async () => {
    env = await setup(ist(TODAY, '19:59'));
    const token = await env.customerToken();
    const skip = await env.req('POST', `/api/app/subscriptions/${env.fx.aliceSub.id}/skip`, { token, body: { date: TOMORROW } });
    expect(skip.status).toBe(200);
    expect(skip.body).toMatchObject({ skipped: true, effectiveDate: TOMORROW, afterCutoff: false });

    const admin = await env.adminToken();
    const sheet = await env.req('GET', '/api/admin/demand/tomorrow', { token: admin });
    expect(sheet.body).toMatchObject({ deliveryDate: TOMORROW, locked: false, lockedAt: null, cutoffAt: '2026-12-08T20:00:00+05:30', totalOrders: 1 });
    expect(sheet.body.lines[0]).toMatchObject({ subscriptionQty: 2, skippedQty: 1, totalQty: 2 });
  });

  it('at 20:00 tomorrow is locked: skips are refused and changes move to the day after tomorrow', async () => {
    env = await setup(ist(TODAY, '20:00'));
    const token = await env.customerToken();
    const skip = await env.req('POST', `/api/app/subscriptions/${env.fx.aliceSub.id}/skip`, { token, body: { date: TOMORROW } });
    expect(skip.status).toBe(409);
    expect(skip.body).toMatchObject({ status: 409, code: 'after_cutoff' });

    const change = await env.req('PATCH', `/api/app/subscriptions/${env.fx.aliceSub.id}`, { token, body: { quantity: 3 } });
    expect(change.status).toBe(200);
    expect(change.body).toMatchObject({ effectiveDate: DAY_AFTER, afterCutoff: true });
    // Tomorrow's order was generated at the cutoff with the old quantity
    expect(await tomorrowQty(env, env.fx.alice.id)).toBe(1);

    const admin = await env.adminToken();
    const sheet = await env.req('GET', '/api/admin/demand/tomorrow', { token: admin });
    expect(sheet.body).toMatchObject({ locked: true, lockedAt: '2026-12-08T20:00:00+05:30' });
  });

  it('a locked sheet stays locked when the cutoff setting is moved later', async () => {
    env = await setup(ist(TODAY, '20:30'));
    const admin = await env.adminToken();
    expect((await env.req('GET', '/api/admin/demand/tomorrow', { token: admin })).body.locked).toBe(true);
    const put = await env.req('PUT', '/api/admin/settings', { token: admin, body: { orderCutoffTime: '22:00' } });
    expect(put.status).toBe(200);
    const sheet = await env.req('GET', '/api/admin/demand/tomorrow', { token: admin });
    expect(sheet.body).toMatchObject({ locked: true, lockedAt: '2026-12-08T20:00:00+05:30' });
  });

  it('a sheet locks even if nobody looked at it before the cutoff moved later', async () => {
    env = await setup(ist(TODAY, '20:30'));
    const admin = await env.adminToken();
    // First request after the cutoff is the settings change itself
    await env.req('PUT', '/api/admin/settings', { token: admin, body: { orderCutoffTime: '22:00' } });
    expect((await env.req('GET', '/api/admin/demand/tomorrow', { token: admin })).body.locked).toBe(true);
  });
});

describe('support actions on behalf of a customer', () => {
  it('before the cutoff an add-on lands tomorrow; a retry with the same key changes nothing', async () => {
    env = await setup(ist(TODAY, '19:00'));
    const admin = await env.adminToken();
    const body = { action: { type: 'add_on', productId: env.fx.curd.id, qty: 1 }, reason: 'Customer called', idempotencyKey: 'k-1' };
    const a = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/actions`, { token: admin, body, headers: { 'idempotency-key': 'k-1' } });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ effectiveDate: TOMORROW, afterCutoff: false });
    const b = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/actions`, { token: admin, body, headers: { 'idempotency-key': 'k-1' } });
    expect(b.body).toEqual(a.body);
    expect(await env.ctx.db.select().from(addOns)).toHaveLength(1);
    const audit = await env.ctx.db.select().from(auditEvents).where(eq(auditEvents.action, 'support.add_on'));
    expect(audit).toHaveLength(1);
    expect(audit[0].summary).toContain('Customer called');
  });

  it('after the cutoff skip_tomorrow skips the day after tomorrow and says so', async () => {
    env = await setup(ist(TODAY, '20:00'));
    const admin = await env.adminToken();
    const r = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/actions`, {
      token: admin,
      body: { action: { type: 'skip_tomorrow', subscriptionId: env.fx.aliceSub.id }, reason: 'Travelling', idempotencyKey: 'k-2' },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ effectiveDate: DAY_AFTER, afterCutoff: true });
    expect(await tomorrowQty(env, env.fx.alice.id)).toBe(1); // tomorrow untouched
  });

  it('change_quantity before vs after the cutoff', async () => {
    env = await setup(ist(TODAY, '19:59'));
    const admin = await env.adminToken();
    const body = (k: string) => ({ action: { type: 'change_quantity', subscriptionId: env.fx.aliceSub.id, quantity: 2 }, reason: 'Guests', idempotencyKey: k });
    const before = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/actions`, { token: admin, body: body('k-3') });
    expect(before.body).toMatchObject({ effectiveDate: TOMORROW, afterCutoff: false });
    env.clock.set(ist(TODAY, '20:00'));
    const after = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/actions`, { token: admin, body: body('k-4') });
    expect(after.body).toMatchObject({ effectiveDate: DAY_AFTER, afterCutoff: true });
    expect(await tomorrowQty(env, env.fx.alice.id)).toBe(2); // the 19:59 change made it into tomorrow
  });

  it('requires a reason and an idempotency key', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const admin = await env.adminToken();
    const r = await env.req('POST', `/api/admin/customers/${env.fx.alice.id}/actions`, {
      token: admin,
      body: { action: { type: 'resume', subscriptionId: env.fx.aliceSub.id }, reason: ' ' },
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation_error');
  });
});
