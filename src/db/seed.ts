/**
 * `npm run db:seed`: wipe the database and load demo data (dummy data only).
 * Uses PGlite at PGLITE_DIR, or Postgres when DATABASE_URL is set.
 */
import { sql } from 'drizzle-orm';
import { loadConfig } from '../config.js';
import { openDb } from './client.js';
import { seedDemo } from './seed-data.js';

const config = loadConfig();
const handle = await openDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir });
const started = Date.now();
try {
  const res = (await handle.db.execute(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not like '__drizzle%'`,
  )) as unknown as { rows: { tablename: string }[] };
  const names = res.rows.map((r) => `"${r.tablename}"`);
  if (names.length) await handle.db.execute(sql.raw(`truncate table ${names.join(', ')} cascade`));
  await seedDemo(handle.db, config, new Date(), (m) => console.log(m));
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s. Admin login: admin@milkofresh.test / admin123`);
} finally {
  await handle.close();
}
