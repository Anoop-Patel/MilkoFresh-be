/**
 * MongoDB connection, index creation and the transaction helper.
 *
 * Transactions are used when the server supports them (replica set, Atlas). On a standalone mongod
 * the same code runs as ordered writes; the unique indexes still make every money movement
 * apply at most once. `withTx` re-runs the operation on a duplicate-key error, so the retry finds
 * the first result and returns it instead of failing.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose, { type Connection } from 'mongoose';
import { createModels, type Models } from './models.js';

// Queries inside connection.transaction() pick up the session automatically
mongoose.set('transactionAsyncLocalStorage', true);
mongoose.set('strictQuery', true);

export interface Mongo {
  conn: Connection;
  models: Models;
  /** True when multi-document transactions are available */
  transactions: boolean;
  dbName: string;
  close: () => Promise<void>;
}

/** Database name from the URI path, or "milkofresh" when the URI has none */
export function dbNameFromUri(uri: string): string {
  const m = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/.exec(uri);
  const name = m?.[1] ? decodeURIComponent(m[1]) : '';
  return name || 'milkofresh';
}

export async function connectMongo(uri: string, opts: { dbName?: string; transactions?: boolean } = {}): Promise<Mongo> {
  const dbName = opts.dbName ?? dbNameFromUri(uri);
  const conn = mongoose.createConnection(uri, { dbName, serverSelectionTimeoutMS: 10_000, autoIndex: false });
  await conn.asPromise();
  const models = createModels(conn);
  // createIndexes also creates the collections, which must exist before use inside a transaction
  for (const model of Object.values(models)) await model.createIndexes();
  const hello = (await conn.db!.admin().command({ hello: 1 })) as { setName?: string; msg?: string };
  const supported = !!hello.setName || hello.msg === 'isdbgrid';
  // opts.transactions = false lets tests exercise the standalone fallback on a replica set
  const transactions = supported && opts.transactions !== false;
  return { conn, models, transactions, dbName, close: () => conn.close() };
}

export async function pingMongo(m: Mongo): Promise<boolean> {
  try {
    await m.conn.db!.admin().command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export function isDupKey(e: unknown): boolean {
  const err = e as { code?: number; cause?: { code?: number }; writeErrors?: { code?: number }[] };
  return err?.code === 11000 || err?.cause?.code === 11000 || !!err?.writeErrors?.some((w) => w.code === 11000);
}

const inTx = new AsyncLocalStorage<true>();

/**
 * Run `fn` as one unit: a transaction when available, plain ordered writes otherwise.
 * Nested calls join the outer unit. A duplicate-key error re-runs `fn` (up to 3 times): the retry
 * sees the document that won the race and returns its result.
 */
export async function withTx<T>(mongo: Pick<Mongo, 'conn' | 'transactions'>, fn: () => Promise<T>): Promise<T> {
  if (inTx.getStore()) return fn();
  for (let attempt = 0; ; attempt++) {
    try {
      return await inTx.run(true, () => (mongo.transactions ? mongo.conn.transaction(() => fn()) : fn()));
    } catch (e) {
      if (isDupKey(e) && attempt < 3) continue;
      throw e;
    }
  }
}
