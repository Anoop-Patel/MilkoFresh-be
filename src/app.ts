import Fastify, { type FastifyError } from 'fastify';
import cors from '@fastify/cors';
import type { Ctx } from './context.js';
import { AppError } from './lib/errors.js';
import authPlugin from './plugins/auth.js';
import { registerRateLimit } from './plugins/rate-limit.js';
import { consumerRoutes } from './modules/app/routes.js';
import { auditRoutes } from './modules/audit/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { complaintRoutes } from './modules/complaints/routes.js';
import { customerRoutes } from './modules/customers/routes.js';
import { deliveryRoutes } from './modules/deliveries/routes.js';
import { demandRoutes } from './modules/demand/routes.js';
import { loyaltyRoutes } from './modules/loyalty/routes.js';
import { offerRoutes } from './modules/offers/routes.js';
import { paymentRoutes, webhookRoutes } from './modules/payments/routes.js';
import { productRoutes } from './modules/products/routes.js';
import { reportRoutes } from './modules/reports/routes.js';
import { riderAppRoutes } from './modules/rider-app/routes.js';
import { riderAdminRoutes } from './modules/riders/routes.js';
import { settingsRoutes } from './modules/settings/routes.js';
import { toIstIso } from './lib/time.js';
import { pingMongo } from './db/mongo.js';

export async function buildApp(ctx: Ctx, opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger ? { level: 'info', redact: ['req.headers.authorization'] } : false,
    bodyLimit: 1_048_576,
    trustProxy: ctx.config.trustProxy,
  });

  // Clients send Content-Type: application/json even without a body; treat an empty body as {}
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const s = (body as string).trim();
    if (!s) return done(null, {});
    try {
      done(null, JSON.parse(s));
    } catch {
      done(new AppError(400, 'invalid_json', 'Body is not valid JSON'), undefined);
    }
  });

  await app.register(cors, {
    origin: ctx.config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Device-Time'],
    exposedHeaders: ['Content-Disposition'],
  });
  await app.register(authPlugin, { secret: ctx.config.jwtSecret, expiresIn: ctx.config.jwtExpiresIn });
  await registerRateLimit(app, ctx);

  // Basic hardening headers on every response (the API serves JSON only)
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      const retry = (err as AppError & { retryAfterSeconds?: number }).retryAfterSeconds;
      if (retry) reply.header('Retry-After', String(retry));
      return reply.status(err.status).send({ status: err.status, code: err.code, message: err.message, ...(retry ? { retryAfterSeconds: retry } : {}) });
    }
    const status = (err as FastifyError).statusCode ?? 500;
    if (status < 500) return reply.status(status).send({ status, code: (err as FastifyError).code ?? 'http_error', message: err.message });
    req.log.error(err);
    return reply.status(500).send({ status: 500, code: 'internal_error', message: 'Something went wrong' });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ status: 404, code: 'no_route', message: `No route for ${req.method} ${req.url.split('?')[0]}` }),
  );
  app.get('/', async () => ({ service: 'MilkoFresh API', health: '/api/health', docs: 'See README.md in the MilkoFresh-be repository' }));

  await app.register(
    async (api) => {
      api.get('/health', async (_req, reply) => {
        const up = await pingMongo(ctx.mongo);
        const razorpay = ctx.razorpay.keyId && ctx.razorpay.keySecret && ctx.razorpay.webhookSecret ? 'configured' : 'missing';
        reply.status(up ? 200 : 503);
        return { ok: up, db: up ? 'up' : 'down', razorpay, transactions: ctx.mongo.transactions, serverTime: toIstIso(ctx.clock.now()) };
      });
      for (const r of [
        authRoutes,
        productRoutes,
        customerRoutes,
        riderAdminRoutes,
        demandRoutes,
        deliveryRoutes,
        settingsRoutes,
        offerRoutes,
        complaintRoutes,
        reportRoutes,
        loyaltyRoutes,
        auditRoutes,
        riderAppRoutes,
        consumerRoutes,
        paymentRoutes,
        webhookRoutes,
      ])
        await api.register(r, { ctx });
    },
    { prefix: '/api' },
  );
  return app;
}
