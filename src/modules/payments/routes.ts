import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { createRecharge, handleWebhook, listPayments, verifyRecharge } from './service.js';

export async function paymentRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const customer = { preHandler: app.auth('customer') };
  app.post('/app/wallet/recharge', customer, async (req) => createRecharge(ctx, req.actor.id, req.body));
  app.post('/app/wallet/recharge/verify', customer, async (req) => verifyRecharge(ctx, req.actor.id, req.body));
  app.get('/app/wallet/payments', customer, async (req) => listPayments(ctx, { customerId: req.actor.id }));
}

/** Webhook needs the raw body for the signature, so it gets its own JSON parser in this scope */
export async function webhookRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  app.post('/webhooks/razorpay', async (req) => {
    const sig = req.headers['x-razorpay-signature'];
    return handleWebhook(ctx, typeof req.body === 'string' ? req.body : '', typeof sig === 'string' ? sig : undefined);
  });
}
