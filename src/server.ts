import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { Ctx } from './context.js';
import { openDb } from './db/client.js';
import { systemClock } from './lib/clock.js';
import { httpRazorpay } from './modules/payments/razorpay.js';

const config = loadConfig();
const handle = await openDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir });
const ctx: Ctx = { db: handle.db, clock: systemClock, config, razorpay: httpRazorpay(config.razorpay), random: Math.random };
const app = await buildApp(ctx, { logger: true });

const shutdown = async (signal: string) => {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await handle.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: config.host });
app.log.info(`Database: ${config.databaseUrl ? 'Postgres (DATABASE_URL)' : `PGlite at ${config.pgliteDir}`}`);
if (!config.razorpay.keyId) app.log.warn('Razorpay keys not set: recharge endpoints will answer 503');
