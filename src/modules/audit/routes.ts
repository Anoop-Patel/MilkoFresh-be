import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { q } from '../../lib/http.js';
import { listAudit } from './service.js';

export async function auditRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  app.get('/admin/audit', { preHandler: app.auth('admin') }, async (req) => listAudit(ctx, q(req)));
}
