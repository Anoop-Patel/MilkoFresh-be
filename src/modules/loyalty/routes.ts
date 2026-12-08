import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { p, q } from '../../lib/http.js';
import { getGrowthSettings } from '../settings/store.js';
import type { ReferralStatus } from '../../types/api.js';
import { createMilestone, listMilestones, listReferrals, listRewards, listScratchCards, updateGrowthSettings, updateMilestone } from './service.js';

export async function loyaltyRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/milestones', admin, async () => listMilestones(ctx.db));
  app.post('/admin/milestones', admin, async (req) => createMilestone(ctx, req.body, req.actor));
  app.patch('/admin/milestones/:id', admin, async (req) => updateMilestone(ctx, p(req).id, req.body, req.actor));
  app.get('/admin/rewards', admin, async (req) => listRewards(ctx.db, { from: q(req).from, to: q(req).to }));
  app.get('/admin/growth/settings', admin, async () => getGrowthSettings(ctx.db));
  app.put('/admin/growth/settings', admin, async (req) => updateGrowthSettings(ctx, req.body, req.actor));
  app.get('/admin/growth/referrals', admin, async (req) => listReferrals(ctx.db, q(req).status as ReferralStatus | undefined));
  app.get('/admin/growth/scratch-cards', admin, async () => listScratchCards(ctx.db));
}
