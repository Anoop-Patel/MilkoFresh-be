import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { updateSettings } from './service.js';
import { getSettings } from './store.js';

export async function settingsRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/settings', admin, async () => getSettings(ctx.db));
  app.put('/admin/settings', admin, async (req) => updateSettings(ctx, req.body, req.actor));
}
