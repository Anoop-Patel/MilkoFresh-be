/**
 * Consumer app API (/api/app/...). All changes respect the order cutoff: before 20:00 IST they
 * apply from tomorrow, after it from the day after tomorrow. Responses carry the effectiveDate.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { claimKey, completeKey, idemKey, releaseKey } from '../../lib/idempotency.js';
import { p, q } from '../../lib/http.js';
import { addDays, cutoffInstant, daysBetween, istDate, ISO_DATE, toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { createComplaint, listComplaints } from '../complaints/service.js';
import { getCustomer, isLowBalance } from '../customers/service.js';
import { listMilestones, listReferrals, listRewards, listScratchCards, scratchCard } from '../loyalty/service.js';
import { activeOffers } from '../offers/service.js';
import { firstOpenDate } from '../orders/locks.js';
import { customerOrders } from '../orders/views.js';
import { listProducts } from '../products/service.js';
import { getSettings } from '../settings/store.js';
import {
  addOn,
  cancelSubscription,
  createSubscription,
  listSubscriptions,
  pauseRange,
  resume,
  skipDate,
  unskipDate,
  updateSubscription,
} from '../subscriptions/service.js';
import { listEntries } from '../wallet/service.js';

export async function consumerRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const me = { preHandler: app.auth('customer') };

  /**
   * Creates that a retry could repeat (new plan, add-on, complaint) run once per Idempotency-Key.
   * The key is scoped to the customer, so one customer's key never matches another's.
   */
  async function once<T>(req: FastifyRequest, scope: string, fn: () => Promise<T>): Promise<T> {
    const key = idemKey(req.headers as Record<string, unknown>, req.body as { idempotencyKey?: unknown } | undefined);
    if (!key) return fn();
    const k = `${req.actor.id}:${key}`;
    const claim = await claimKey<T>(ctx.db, ctx.clock.now(), scope, k);
    if (!claim.claimed) return claim.response;
    try {
      const result = await fn();
      await completeKey(ctx.db, scope, k, result);
      return result;
    } catch (e) {
      await releaseKey(ctx.db, scope, k);
      throw e;
    }
  }

  app.get('/app/me', me, async (req) => getCustomer(ctx, req.actor.id));
  app.patch('/app/me', me, async (req) => {
    const b = parse(
      z
        .object({
          name: z.string().trim().min(1),
          address: z.string().trim().min(1),
          area: z.string().trim(),
          deliveryInstructions: z.string().trim(),
          lat: z.number().min(-90).max(90),
          lng: z.number().min(-180).max(180),
        })
        .partial(),
      req.body ?? {},
    );
    if (Object.keys(b).length) await ctx.db.Customer.updateOne({ _id: req.actor.id }, { $set: b });
    return getCustomer(ctx, req.actor.id);
  });

  /** Server clock, tomorrow's cutoff and the first date a change can still affect */
  app.get('/app/schedule', me, async () => {
    const now = ctx.clock.now();
    const s = await getSettings(ctx.db);
    const open = await firstOpenDate(ctx);
    const tomorrow = addDays(istDate(now), 1);
    return {
      serverTime: toIstIso(now),
      today: istDate(now),
      tomorrowCutoffAt: toIstIso(cutoffInstant(tomorrow, s.orderCutoffTime)),
      tomorrowLocked: open.afterCutoff,
      firstOpenDate: open.date,
    };
  });

  app.get('/app/products', me, async () => listProducts(ctx, true));
  app.get('/app/offers', me, async () => activeOffers(ctx));

  app.get('/app/subscriptions', me, async (req) => listSubscriptions(ctx, req.actor.id));
  app.post('/app/subscriptions', me, async (req) => once(req, 'app.subscription', () => createSubscription(ctx, req.actor.id, req.body)));
  app.patch('/app/subscriptions/:id', me, async (req) => updateSubscription(ctx, req.actor.id, p(req).id, req.body));
  app.delete('/app/subscriptions/:id', me, async (req) => cancelSubscription(ctx, req.actor.id, p(req).id));
  app.post('/app/subscriptions/:id/skip', me, async (req) => {
    const b = parse(z.object({ date: z.string().regex(ISO_DATE, 'date must be YYYY-MM-DD') }), req.body);
    return skipDate(ctx, req.actor.id, p(req).id, b.date, 'customer');
  });
  app.delete('/app/subscriptions/:id/skip/:date', me, async (req) => unskipDate(ctx, req.actor.id, p(req).id, p(req).date));
  app.post('/app/subscriptions/:id/pause', me, async (req) => {
    const b = parse(z.object({ from: z.string().regex(ISO_DATE), to: z.string().regex(ISO_DATE) }), req.body);
    return pauseRange(ctx, req.actor.id, p(req).id, b.from, b.to);
  });
  app.post('/app/subscriptions/:id/resume', me, async (req) => resume(ctx, req.actor.id, p(req).id));
  app.post('/app/add-ons', me, async (req) => once(req, 'app.addon', () => addOn(ctx, req.actor.id, req.body, 'customer')));

  app.get('/app/wallet', me, async (req) => {
    const c = await getCustomer(ctx, req.actor.id);
    const s = await getSettings(ctx.db);
    return {
      balance: c.walletBalance,
      dailySubscriptionCost: c.dailySubscriptionCost,
      daysOfCover: c.dailySubscriptionCost ? Math.floor(c.walletBalance / c.dailySubscriptionCost) : null,
      lowBalance: isLowBalance(c, s),
      entries: await listEntries(ctx.db, req.actor.id),
    };
  });

  /** Order calendar, newest first. Default: last 7 days to 7 days ahead; at most 62 days. */
  app.get('/app/orders', me, async (req) => {
    const today = istDate(ctx.clock.now());
    const from = q(req).from ?? addDays(today, -7);
    const to = q(req).to ?? addDays(today, 7);
    if (!ISO_DATE.test(from) || !ISO_DATE.test(to) || to < from) throw badRequest('from and to must be YYYY-MM-DD, from <= to');
    if (daysBetween(from, to) > 61) throw badRequest('Range can be at most 62 days');
    return customerOrders(ctx, req.actor.id, from, to);
  });

  app.get('/app/loyalty', me, async (req) => {
    const c = await getCustomer(ctx, req.actor.id);
    const ms = (await listMilestones(ctx.db)).filter((m) => m.isActive);
    return {
      streakDays: c.streakDays,
      level: c.level,
      nextMilestone: ms.find((m) => m.streakDays > c.streakDays) ?? null,
      milestones: ms,
      rewards: await listRewards(ctx.db, { customerId: req.actor.id }),
    };
  });
  app.get('/app/referrals', me, async (req) => {
    const c = await getCustomer(ctx, req.actor.id);
    return { code: c.referralCode, referrals: await listReferrals(ctx.db, undefined, req.actor.id) };
  });
  app.get('/app/scratch-cards', me, async (req) => listScratchCards(ctx.db, req.actor.id));
  app.post('/app/scratch-cards/:id/scratch', me, async (req) => scratchCard(ctx, req.actor.id, p(req).id));

  app.get('/app/complaints', me, async (req) => listComplaints(ctx, undefined, req.actor.id));
  app.post('/app/complaints', me, async (req) => once(req, 'app.complaint', () => createComplaint(ctx, req.actor.id, req.body)));
}
