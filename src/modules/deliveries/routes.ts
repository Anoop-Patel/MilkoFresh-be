import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { p } from '../../lib/http.js';
import { routeStops, todayStatus } from './service.js';

export async function deliveryRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/deliveries/today', admin, async () => todayStatus(ctx));
  app.get('/admin/deliveries/today/:riderId', admin, async (req) => routeStops(ctx, p(req).riderId));
}
