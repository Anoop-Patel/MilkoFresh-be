import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ist, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

describe('rider route for the phone', () => {
  it('gives each stop the phone, coordinates, instructions and bottles to collect', async () => {
    env = await setup(ist(TODAY, '05:30'));
    const token = await env.riderToken();
    const res = await env.req('GET', '/api/rider/route', { token, headers: { 'x-device-time': ist(TODAY, '05:30').toISOString() } });
    expect(res.status).toBe(200);
    const alice = (res.body.stops as Record<string, unknown>[]).find((s) => s.customerId === env.fx.alice._id)!;
    expect(alice).toMatchObject({ phone: '9000000101', deliveryInstructions: expect.any(String), bottlesDue: 1 });
    expect(typeof alice.lat).toBe('number');
    expect(typeof alice.lng).toBe('number');
  });
});

describe('customer creates are idempotent', () => {
  it('a retried add-on with the same Idempotency-Key is added once', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const token = await env.customerToken();
    const key = randomUUID();
    const body = { productId: env.fx.milk._id, qty: 1 };
    const a = await env.req('POST', '/api/app/add-ons', { token, body, headers: { 'idempotency-key': key } });
    const b = await env.req('POST', '/api/app/add-ons', { token, body, headers: { 'idempotency-key': key } });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(await env.ctx.db.AddOn.countDocuments({ customerId: env.fx.alice._id })).toBe(1);

    // A different key is a new add-on
    await env.req('POST', '/api/app/add-ons', { token, body, headers: { 'idempotency-key': randomUUID() } });
    expect(await env.ctx.db.AddOn.countDocuments({ customerId: env.fx.alice._id })).toBe(2);
  });
});

describe("rider preview of tomorrow's route", () => {
  it('drops a stop as soon as the customer skips tomorrow before the cutoff', async () => {
    env = await setup(ist(TODAY, '18:00'));
    const rider = await env.riderToken();
    const before = await env.req('GET', '/api/rider/route/tomorrow', { token: rider });
    expect(before.status).toBe(200);
    expect(before.body.locked).toBe(false);
    expect(before.body.stops.map((s: { customerId: string }) => s.customerId)).toContain('c-alice');

    const customer = await env.customerToken('9000000101');
    const skip = await env.req('POST', '/api/app/subscriptions/s-alice/skip', { token: customer, body: { date: before.body.date } });
    expect(skip.status).toBeLessThan(300);

    const after = await env.req('GET', '/api/rider/route/tomorrow', { token: rider });
    expect(after.body.stops.map((s: { customerId: string }) => s.customerId)).not.toContain('c-alice');
  });

  it('shows the locked list after the cutoff', async () => {
    env = await setup(ist(TODAY, '20:30'));
    const res = await env.req('GET', '/api/rider/route/tomorrow', { token: await env.riderToken() });
    expect(res.status).toBe(200);
    expect(res.body.locked).toBe(true);
    expect(res.body.stops.length).toBeGreaterThan(0);
  });
});
