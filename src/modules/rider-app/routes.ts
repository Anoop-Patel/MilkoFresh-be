/**
 * Rider phone API. Every request should send X-Device-Time (the phone's clock, ISO-8601);
 * the server measures the clock skew from it and corrects action times.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { istDate, lockoutInstant, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { getRider } from '../auth/service.js';
import { routeStops } from '../deliveries/service.js';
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
    return { id: r.id, name: r.name, phone: r.phone, routeName: r.routeName };
  });

  /** Today's route with stops, plus the timing the app needs for its countdown */
  app.get('/rider/route', rider, async (req) => {
    const skew = await measureSkew(ctx, req.actor.id, deviceTime(req));
    const now = ctx.clock.now();
    const settings = await getSettings(ctx.db);
    const date = istDate(now);
    const lockoutAt = lockoutInstant(date, settings.riderLockoutTime);
    const r = await getRider(ctx, req.actor.id);
    return {
      riderId: r.id,
      routeName: r.routeName,
      date,
      serverTime: toIstIso(now),
      clockSkewSeconds: skew,
      lockoutAt: toIstIso(lockoutAt),
      locked: now >= lockoutAt,
      offlineSyncGraceMinutes: settings.offlineSyncGraceMinutes,
      stops: await routeStops(ctx, r.id, date),
    };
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
