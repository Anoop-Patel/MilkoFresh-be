/**
 * Builds the app from the environment. Shared by the long-running server (src/server.ts)
 * and the Vercel serverless function (api/index.js). Throws instead of exiting.
 */
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import type { Ctx } from './context.js';
import { connectMongo, type Mongo } from './db/mongo.js';
import { seedDemo } from './db/seed-data.js';
import { systemClock } from './lib/clock.js';
import { httpRazorpay } from './modules/payments/razorpay.js';

export interface Booted {
  app: FastifyInstance;
  ctx: Ctx;
  mongo: Mongo;
  config: Config;
}

export const MISSING_URI_HELP = [
  'MONGODB_URI is not set. Add it to .env in the project root (or to the host\'s environment variables), for example:',
  '',
  '  MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/milkofresh   (MongoDB Atlas)',
  '  MONGODB_URI=mongodb://127.0.0.1:27017/milkofresh                              (local mongod)',
  '',
  'See README.md, "Setup in 3 steps".',
];

export async function bootstrap(opts: { logger: boolean; seedIfEmpty: boolean }): Promise<Booted> {
  const config = loadConfig();
  if (!config.mongodbUri) throw new ConfigError(MISSING_URI_HELP.join('\n'));

  let mongo: Mongo;
  try {
    mongo = await connectMongo(config.mongodbUri);
  } catch (e) {
    throw new ConfigError(
      `Could not connect to MongoDB: ${(e as Error).message}\nCheck MONGODB_URI. On Atlas, also allow the server's IP under Network Access (0.0.0.0/0 for Vercel/Render) and check the user/password (URL-encode special characters, e.g. @ as %40).`,
    );
  }

  const ctx: Ctx = { db: mongo.models, mongo, clock: systemClock, config, razorpay: httpRazorpay(config.razorpay), random: Math.random };
  const app = await buildApp(ctx, { logger: opts.logger });

  app.log.info(
    `MongoDB database "${mongo.dbName}" connected. ${mongo.transactions ? 'Transactions: ON (replica set)' : 'Transactions: OFF (standalone server; using ordered writes guarded by unique indexes)'}`,
  );
  const rz = config.razorpay;
  if (!rz.keyId || !rz.keySecret) app.log.warn('Razorpay keys are missing: recharge endpoints answer 503 payments_not_configured. Everything else works.');
  else if (!rz.webhookSecret) app.log.warn('RAZORPAY_WEBHOOK_SECRET is not set: recharges work (verified by signature), the webhook endpoint answers 503.');

  if (opts.seedIfEmpty && config.demoMode && (await mongo.models.Product.estimatedDocumentCount()) === 0) {
    app.log.info('Empty database: loading demo data (first boot, DEMO_MODE on)...');
    await seedDemo(ctx.mongo, config, new Date(), (m) => app.log.info(m));
    app.log.info('Demo data loaded. Admin login: admin@milkofresh.test / admin123');
  }
  return { app, ctx, mongo, config };
}
