import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { idemKey } from '../../lib/idempotency.js';
import { p, q } from '../../lib/http.js';
import { listRewards } from '../loyalty/service.js';
import { adminOrderWindow, customerOrders } from '../orders/views.js';
import { supportAction } from '../subscriptions/service.js';
import { adjustWallet, listEntries } from '../wallet/service.js';
import { customerName, getCustomer, listCustomers } from './service.js';

export async function customerRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/customers', admin, async (req) => listCustomers(ctx, q(req)));
  app.get('/admin/customers/:id', admin, async (req) => getCustomer(ctx, p(req).id));
  app.get('/admin/customers/:id/wallet', admin, async (req) => {
    await customerName(ctx.db, p(req).id);
    return listEntries(ctx.db, p(req).id);
  });
  app.post('/admin/customers/:id/wallet/adjustments', admin, async (req) =>
    adjustWallet(ctx, p(req).id, req.body, idemKey(req.headers, req.body as { idempotencyKey?: string }), req.actor),
  );
  app.get('/admin/customers/:id/orders', admin, async (req) => {
    await customerName(ctx.db, p(req).id);
    const w = adminOrderWindow(ctx.clock.now());
    return customerOrders(ctx, p(req).id, w.from, w.to);
  });
  app.post('/admin/customers/:id/actions', admin, async (req) =>
    supportAction(ctx, p(req).id, req.body, idemKey(req.headers, req.body as { idempotencyKey?: string }), req.actor),
  );
  app.get('/admin/customers/:id/rewards', admin, async (req) => {
    await customerName(ctx.db, p(req).id);
    return listRewards(ctx.db, { customerId: p(req).id });
  });
}
