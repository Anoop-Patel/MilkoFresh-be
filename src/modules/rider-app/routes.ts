/**
 * Rider phone API. Every request should send X-Device-Time (the phone's clock, ISO-8601);
 * the server measures the clock skew from it and corrects action times.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { addDays, istDate, lockoutInstant, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { getRider } from '../auth/service.js';
import { routeStops } from '../deliveries/service.js';
import { ensureLocks, lockInfo } from '../orders/locks.js';
import { projectOrders } from '../orders/projection.js';
import { measureSkew, processAction, type ActionResult } from '../riders/sync.js';
import { getSettings } from '../settings/store.js';

const deviceTime = (req: FastifyRequest) => {
  const h = req.headers['x-device-time'];
  return typeof h === 'string' ? h : undefined;
};

export async function riderAppRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const rider = { preHandler: app.auth('rider') };

  app.get('/rider/me', rider, async (req) => {
    const r = await getRider(ctx, req.actor.id);
    return { id: r._id, name: r.name, phone: r.phone, routeName: r.routeName };
  });

  /**
   * The admin stop view plus what a rider needs at the door: phone to call, coordinates for
   * Maps, delivery instructions and bottles to collect.
   */
  async function riderStops(riderId: string, date: string) {
    const stops = await routeStops(ctx, riderId, date);
    if (!stops.length) return stops;
    const ids = stops.map((s) => s.orderId);
    const [orders, custs] = await Promise.all([
      ctx.db.Order.find({ _id: { $in: ids } }, { bottlesDue: 1 }).lean(),
      ctx.db.Customer.find({ _id: { $in: stops.map((s) => s.customerId) } }, { phone: 1, lat: 1, lng: 1, deliveryInstructions: 1 }).lean(),
    ]);
    const om = new Map(orders.map((o) => [String(o._id), o]));
    const cm = new Map(custs.map((c) => [c._id, c]));
    return stops.map((s) => {
      const c = cm.get(s.customerId);
      return {
        ...s,
        phone: c?.phone ?? '',
        lat: c?.lat,
        lng: c?.lng,
        deliveryInstructions: c?.deliveryInstructions ?? '',
        bottlesDue: om.get(s.orderId)?.bottlesDue ?? 0,
      };
    });
  }

  /** Today's route with stops, plus the timing the app needs for its countdown */
  app.get('/rider/route', rider, async (req) => {
    const skew = await measureSkew(ctx, req.actor.id, deviceTime(req));
    const now = ctx.clock.now();
    const settings = await getSettings(ctx.db);
    const date = istDate(now);
    const lockoutAt = lockoutInstant(date, settings.riderLockoutTime);
    const r = await getRider(ctx, req.actor.id);
    return {
      riderId: r._id,
      routeName: r.routeName,
      date,
      serverTime: toIstIso(now),
      clockSkewSeconds: skew,
      lockoutAt: toIstIso(lockoutAt),
      locked: now >= lockoutAt,
      offlineSyncGraceMinutes: settings.offlineSyncGraceMinutes,
      stops: await riderStops(r._id, date),
    };
  });

  /**
   * Read-only preview of tomorrow's route. Before the cutoff it is projected live from the
   * subscriptions (so a customer's skip removes the stop at once); after the cutoff it is the
   * locked list. Stops can only be marked on the day itself, through /rider/route.
   */
  app.get('/rider/route/tomorrow', rider, async (req) => {
    await ensureLocks(ctx);
    const r = await getRider(ctx, req.actor.id);
    const date = addDays(istDate(ctx.clock.now()), 1);
    const lock = await lockInfo(ctx, date);
    let stops: { customerId: string; customerName: string; address: string; items: { productName: string; unit: string; qty: number }[] }[];
    if (lock.locked) {
      stops = (await routeStops(ctx, r._id, date)).map((s) => ({
        customerId: s.customerId,
        customerName: s.customerName,
        address: s.address,
        items: s.items.map((i) => ({ productName: i.productName, unit: i.unit, qty: i.qty })),
      }));
    } else {
      const mine = (await projectOrders(ctx.db, date)).filter((o) => o.riderId === r._id && o.items.length);
      const custs = new Map((await ctx.db.Customer.find({ _id: { $in: mine.map((o) => o.customerId) } }, { name: 1, address: 1 }).lean()).map((c) => [c._id, c]));
      stops = mine
        .sort((a, b) => a.routeSequence - b.routeSequence)
        .map((o) => ({
          customerId: o.customerId,
          customerName: custs.get(o.customerId)?.name ?? '',
          address: custs.get(o.customerId)?.address ?? '',
          items: o.items.map((i) => ({ productName: i.productName, unit: i.unit, qty: i.qty })),
        }));
    }
    const load = new Map<string, { productName: string; unit: string; qty: number }>();
    for (const s of stops)
      for (const i of s.items) {
        const k = `${i.productName}|${i.unit}`;
        load.set(k, { ...i, qty: (load.get(k)?.qty ?? 0) + i.qty });
      }
    return { date, routeName: r.routeName, locked: lock.locked, cutoffAt: lock.cutoffAt, serverTime: toIstIso(ctx.clock.now()), stops, load: [...load.values()] };
  });

  /** One stop action, sent online */
  app.post('/rider/actions', rider, async (req): Promise<ActionResult> => {
    const skew = await measureSkew(ctx, req.actor.id, deviceTime(req));
    return processAction(ctx, req.actor.id, req.body, { skewSeconds: skew, viaSync: false });
  });

  /** Batch of actions queued while offline. Each item gets its own decision. */
  app.post('/rider/sync', rider, async (req) => {
    const b = parse(z.object({ actions: z.array(z.unknown()).min(1).max(500) }), req.body);
    const skew = await measureSkew(ctx, req.actor.id, deviceTime(req));
    const sorted = [...b.actions].sort((x, y) =>
      String((x as { deviceTime?: string })?.deviceTime ?? '').localeCompare(String((y as { deviceTime?: string })?.deviceTime ?? '')),
    );
    const results: (ActionResult | { actionId: string | null; error: { code: string; message: string } })[] = [];
    for (const a of sorted) {
      try {
        results.push(await processAction(ctx, req.actor.id, a, { skewSeconds: skew, viaSync: true }));
      } catch (e) {
        const err = e as { code?: string; message: string; status?: number };
        if (!err.status || err.status >= 500) throw e;
        results.push({ actionId: (a as { actionId?: string })?.actionId ?? null, error: { code: err.code ?? 'validation_error', message: err.message } });
      }
    }
    if (!results.length) throw badRequest('No actions');
    return { clockSkewSeconds: skew, results };
  });
}
