import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { q } from '../../lib/http.js';
import { listPayments } from '../payments/service.js';
import { dailyReports, dashboard, financeSummary, wastageReport, window } from './service.js';

export async function reportRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/dashboard', admin, async () => dashboard(ctx));
  app.get('/admin/reports/daily', admin, async (req) => dailyReports(ctx, q(req).from, q(req).to));
  app.get('/admin/reports/wastage', admin, async (req) => wastageReport(ctx, q(req).from, q(req).to));
  app.get('/admin/finance/summary', admin, async (req) => financeSummary(ctx, q(req).from, q(req).to));
  app.get('/admin/finance/payments', admin, async (req) => {
    const w = window(ctx.clock.now(), q(req).from, q(req).to);
    return listPayments(ctx, { ...w, status: q(req).status });
  });
}
