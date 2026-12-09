/**
 * Entry point. Needs only MONGODB_URI (and the Razorpay test keys for payments) in .env.
 */
import { buildApp } from './app.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import type { Ctx } from './context.js';
import { connectMongo, type Mongo } from './db/mongo.js';
import { seedDemo } from './db/seed-data.js';
import { systemClock } from './lib/clock.js';
import { httpRazorpay } from './modules/payments/razorpay.js';

function fail(lines: string[]): never {
  console.error(['', ...lines, ''].join('\n'));
  process.exit(1);
}

let config: Config;
try {
  config = loadConfig();
} catch (e) {
  if (e instanceof ConfigError) fail([`Config error: ${e.message}`]);
  throw e;
}

if (!config.mongodbUri)
  fail([
    'MONGODB_URI is not set. Add it to .env in the project root, for example:',
    '',
    '  MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/milkofresh   (MongoDB Atlas)',
    '  MONGODB_URI=mongodb://127.0.0.1:27017/milkofresh                              (local mongod)',
    '',
    'Then run `npm run dev` again. See README.md, "Setup in 3 steps".',
  ]);

let mongo: Mongo;
try {
  mongo = await connectMongo(config.mongodbUri);
} catch (e) {
  fail([
    `Could not connect to MongoDB: ${(e as Error).message}`,
    'Check MONGODB_URI in .env. On Atlas, also allow your IP under Network Access and check the user/password.',
  ]);
}

const ctx: Ctx = { db: mongo.models, mongo, clock: systemClock, config, razorpay: httpRazorpay(config.razorpay), random: Math.random };
const app = await buildApp(ctx, { logger: true });

app.log.info(
  `MongoDB database "${mongo.dbName}" connected. ${mongo.transactions ? 'Transactions: ON (replica set)' : 'Transactions: OFF (standalone server; using ordered writes guarded by unique indexes)'}`,
);
if (!config.razorpay.keyId || !config.razorpay.keySecret || !config.razorpay.webhookSecret)
  app.log.warn('Razorpay keys are missing: recharge and webhook endpoints answer 503 payments_not_configured. Everything else works.');

if (config.demoMode && (await mongo.models.Product.estimatedDocumentCount()) === 0) {
  app.log.info('Empty database: loading demo data (first boot, DEMO_MODE on)...');
  await seedDemo(ctx.mongo, config, new Date(), (m) => app.log.info(m));
  app.log.info('Demo data loaded. Admin login: admin@milkofresh.test / admin123');
}

const shutdown = async (signal: string) => {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await mongo.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: config.host });
