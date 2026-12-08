import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { idemKey } from '../../lib/idempotency.js';
import { p, q } from '../../lib/http.js';
import { listComplaints, resolveComplaint } from './service.js';

export async function complaintRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/complaints', admin, async (req) => listComplaints(ctx, q(req).status));
  app.post('/admin/complaints/:id/resolution', admin, async (req) =>
    resolveComplaint(ctx, p(req).id, req.body, idemKey(req.headers, req.body as { idempotencyKey?: string }), req.actor),
  );
}
