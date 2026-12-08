import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { p } from '../../lib/http.js';
import { createOffer, listOffers, offerStats, updateOffer } from './service.js';

export async function offerRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/offers', admin, async () => listOffers(ctx));
  app.post('/admin/offers', admin, async (req) => createOffer(ctx, req.body, req.actor));
  app.get('/admin/offers/stats', admin, async () => offerStats(ctx));
  app.patch('/admin/offers/:id', admin, async (req) => updateOffer(ctx, p(req).id, req.body, req.actor));
}
