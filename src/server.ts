/**
 * Long-running server for local development and hosts like Render or Railway.
 * Needs only MONGODB_URI (and the Razorpay test keys for payments) in .env.
 */
import { bootstrap, type Booted } from './bootstrap.js';
import { ConfigError } from './config.js';

let booted: Booted;
try {
  booted = await bootstrap({ logger: true, seedIfEmpty: true });
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`\n${e.message}\n`);
    process.exit(1);
  }
  throw e;
}
const { app, mongo, config } = booted;

const shutdown = async (signal: string) => {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await mongo.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: config.host });
