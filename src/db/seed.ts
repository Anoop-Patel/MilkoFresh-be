/**
 * `npm run db:seed` loads the demo data into an empty database.
 * `npm run db:seed -- --reset` wipes every MilkoFresh collection first, then reseeds.
 */
import { loadConfig } from '../config.js';
import { connectMongo } from './mongo.js';
import { seedDemo } from './seed-data.js';

const reset = process.argv.includes('--reset');
const config = loadConfig();
if (!config.mongodbUri) {
  console.error('MONGODB_URI is not set. Add it to .env (see .env.example).');
  process.exit(1);
}
if (!config.demoMode) {
  console.error('Refusing to seed demo data: DEMO_MODE is off (it is off by default in production). Set DEMO_MODE=true for a demo deployment.');
  process.exit(1);
}
const mongo = await connectMongo(config.mongodbUri);
const started = Date.now();
try {
  if (reset) {
    for (const m of Object.values(mongo.models) as unknown as { deleteMany: (f: object) => Promise<unknown> }[]) await m.deleteMany({});
    console.log(`Wiped database "${mongo.dbName}".`);
  } else if ((await mongo.models.Product.estimatedDocumentCount()) > 0) {
    console.log(`Database "${mongo.dbName}" already has data. Use \`npm run db:seed -- --reset\` to wipe and reseed.`);
    process.exitCode = 0;
  }
  if (reset || (await mongo.models.Product.estimatedDocumentCount()) === 0) {
    await seedDemo(mongo, config, new Date(), (m) => console.log(m));
    console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s. Admin login: admin@milkofresh.test / admin123`);
  }
} finally {
  await mongo.close();
}
