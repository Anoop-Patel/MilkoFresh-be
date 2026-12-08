import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { p, q } from '../../lib/http.js';
import { assignRoute, createRider, getRoute, leaderboard, listRiders, listSyncEvents, shifts, updateRider } from './service.js';

export async function riderAdminRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/riders', admin, async () => listRiders(ctx));
  app.post('/admin/riders', admin, async (req) => createRider(ctx, req.body, req.actor));
  app.get('/admin/riders/shifts', admin, async (req) => shifts(ctx, q(req).date));
  app.get('/admin/riders/leaderboard', admin, async (req) => leaderboard(ctx, Number(q(req).days ?? 30)));
  app.patch('/admin/riders/:id', admin, async (req) => updateRider(ctx, p(req).id, req.body, req.actor));
  app.get('/admin/riders/:id/route', admin, async (req) => getRoute(ctx, p(req).id));
  app.put('/admin/riders/:id/route', admin, async (req) => assignRoute(ctx, p(req).id, req.body, req.actor));
  app.get('/admin/sync-events', admin, async (req) => listSyncEvents(ctx, q(req)));
}
