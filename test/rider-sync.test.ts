import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { customers, orders, riderSyncEvents, walletEntries } from '../src/db/schema.js';
import { ist, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

const at = (hhmm: string) => ist(TODAY, hhmm);
const iso = (d: Date) => d.toISOString();

async function start(hhmm: string) {
  env = await setup(at(hhmm));
  const token = await env.riderToken();
  // Loading the route generates today's orders (locked at yesterday's cutoff)
  const route = await env.req('GET', '/api/rider/route', { token, headers: { 'x-device-time': iso(at(hhmm)) } });
  expect(route.status).toBe(200);
  const stops = route.body.stops as { orderId: string; customerId: string }[];
  const aliceOrder = stops.find((s) => s.customerId === env.fx.alice.id)!.orderId;
  const bobOrder = stops.find((s) => s.customerId === env.fx.bob.id)!.orderId;
  return { token, aliceOrder, bobOrder };
}

const balance = async () => (await env.ctx.db.select().from(customers).where(eq(customers.id, env.fx.alice.id)))[0].walletBalance;
const charges = async (orderId: string) => env.ctx.db.select().from(walletEntries).where(eq(walletEntries.orderId, orderId));
const orderRow = async (id: string) => (await env.ctx.db.select().from(orders).where(eq(orders.id, id)))[0];

describe('rider stop actions', () => {
  it('accepts before the lockout, charges once, and treats a replayed actionId as a duplicate', async () => {
    const { token, aliceOrder } = await start('06:00');
    const action = { actionId: randomUUID(), orderId: aliceOrder, action: 'delivered', bottlesCollected: 1, deviceTime: iso(at('06:00')), proof: { kind: 'gps', lat: 19.01, lng: 72.82 } };
    const first = await env.req('POST', '/api/rider/actions', { token, body: action, headers: { 'x-device-time': iso(at('06:00')) } });
    expect(first.body).toMatchObject({ decision: 'accepted', orderStatus: 'delivered', clockSkewSeconds: 0 });
    expect(await balance()).toBe(50000 - 3500);

    const again = await env.req('POST', '/api/rider/actions', { token, body: action, headers: { 'x-device-time': iso(at('06:00')) } });
    expect(again.body).toMatchObject({ decision: 'duplicate', originalDecision: 'accepted' });
    expect(await balance()).toBe(50000 - 3500);
    expect(await charges(aliceOrder)).toHaveLength(1);
    expect((await orderRow(aliceOrder)).charged).toBe(true);
  });

  it('rejects a conflicting second outcome for the same order', async () => {
    const { token, aliceOrder } = await start('06:00');
    await env.req('POST', '/api/rider/actions', { token, body: { actionId: randomUUID(), orderId: aliceOrder, action: 'delivered', deviceTime: iso(at('06:00')) } });
    const r = await env.req('POST', '/api/rider/actions', {
      token,
      body: { actionId: randomUUID(), orderId: aliceOrder, action: 'not_delivered', reason: 'gate_locked', deviceTime: iso(at('06:01')) },
    });
    expect(r.body.decision).toBe('rejected_conflict');
    expect((await orderRow(aliceOrder)).status).toBe('delivered');
    expect(await charges(aliceOrder)).toHaveLength(1);
  });

  it('not delivered never charges the wallet', async () => {
    const { token, aliceOrder } = await start('06:00');
    const r = await env.req('POST', '/api/rider/actions', {
      token,
      body: { actionId: randomUUID(), orderId: aliceOrder, action: 'not_delivered', reason: 'customer_unavailable', deviceTime: iso(at('06:00')) },
    });
    expect(r.body.decision).toBe('accepted');
    expect(await balance()).toBe(50000);
    expect(await charges(aliceOrder)).toHaveLength(0);
  });

  it('corrects the device time by the measured clock skew', async () => {
    const { token, aliceOrder } = await start('06:59');
    // Phone runs 5 minutes fast: its 07:04 is really 06:59, before the lockout
    const phoneNow = new Date(at('06:59').getTime() + 5 * 60_000);
    const r = await env.req('POST', '/api/rider/actions', {
      token,
      headers: { 'x-device-time': iso(phoneNow) },
      body: { actionId: randomUUID(), orderId: aliceOrder, action: 'delivered', deviceTime: iso(phoneNow) },
    });
    expect(r.body).toMatchObject({ decision: 'accepted', clockSkewSeconds: 300, correctedTime: '2026-12-08T06:59:00+05:30' });
  });

  it('offline actions: accepted_late within the grace, rejected_late after it, rejected_late if captured after the lockout', async () => {
    const { token, aliceOrder, bobOrder } = await start('06:00');
    // 07:20: synced 20 min after the 07:00 lockout (grace 30), captured 06:50
    env.clock.set(at('07:20'));
    const sync1 = await env.req('POST', '/api/rider/sync', {
      token,
      headers: { 'x-device-time': iso(at('07:20')) },
      body: { actions: [{ actionId: randomUUID(), orderId: aliceOrder, action: 'delivered', deviceTime: iso(at('06:50')) }] },
    });
    expect(sync1.body.results[0]).toMatchObject({ decision: 'accepted_late' });
    expect(await charges(aliceOrder)).toHaveLength(1);

    // 07:31: beyond the grace
    env.clock.set(at('07:31'));
    const sync2 = await env.req('POST', '/api/rider/sync', {
      token,
      headers: { 'x-device-time': iso(at('07:31')) },
      body: {
        actions: [
          { actionId: randomUUID(), orderId: bobOrder, action: 'delivered', cashCollected: 7000, deviceTime: iso(at('06:55')) },
          { actionId: randomUUID(), orderId: bobOrder, action: 'delivered', deviceTime: iso(at('07:05')) },
        ],
      },
    });
    expect(sync2.body.results.map((r: { decision: string }) => r.decision)).toEqual(['rejected_late', 'rejected_late']);
    expect(sync2.body.results[1].reason).toContain('after the 07:00 lockout');
    expect((await orderRow(bobOrder)).status).toBe('pending'); // shows as missed to clients
    const stops = await env.req('GET', `/api/admin/deliveries/today/${env.fx.riderId}`, { token: await env.adminToken() });
    expect(stops.body.find((s: { orderId: string }) => s.orderId === bobOrder)).toMatchObject({ status: 'not_delivered', reason: 'missed_delivery_window' });
  });

  it('records every action as a sync event, including duplicates and rejections', async () => {
    const { token, aliceOrder } = await start('06:00');
    const a = { actionId: randomUUID(), orderId: aliceOrder, action: 'delivered', deviceTime: iso(at('06:00')) };
    await env.req('POST', '/api/rider/actions', { token, body: a });
    await env.req('POST', '/api/rider/actions', { token, body: a });
    await env.req('POST', '/api/rider/actions', { token, body: { ...a, actionId: randomUUID(), action: 'not_delivered', reason: 'gate_locked' } });
    const admin = await env.adminToken();
    const events = await env.req('GET', `/api/admin/sync-events?date=${TODAY}`, { token: admin });
    expect(events.body.map((e: { decision: string }) => e.decision).sort()).toEqual(['accepted', 'duplicate', 'rejected_conflict']);
    expect(events.body[0]).toMatchObject({ riderName: 'Test Rider', customerName: 'Alice Test', queuedOffline: false });
    const only = await env.req('GET', `/api/admin/sync-events?date=${TODAY}&decision=duplicate`, { token: admin });
    expect(only.body).toHaveLength(1);
    expect(await env.ctx.db.select().from(riderSyncEvents).where(and(eq(riderSyncEvents.orderId, aliceOrder)))).toHaveLength(3);
  });

  it('rejects an order that is not on the rider route and validates the payload', async () => {
    const { token } = await start('06:00');
    const r = await env.req('POST', '/api/rider/actions', { token, body: { actionId: randomUUID(), orderId: 'nope', action: 'delivered', deviceTime: iso(at('06:00')) } });
    expect(r.body.decision).toBe('rejected_conflict');
    const bad = await env.req('POST', '/api/rider/actions', { token, body: { actionId: 'not-a-uuid', orderId: 'x', action: 'delivered', deviceTime: iso(at('06:00')) } });
    expect(bad.status).toBe(400);
    const noReason = await env.req('POST', '/api/rider/actions', { token, body: { actionId: randomUUID(), orderId: 'x', action: 'not_delivered', deviceTime: iso(at('06:00')) } });
    expect(noReason.status).toBe(400);
  });
});
