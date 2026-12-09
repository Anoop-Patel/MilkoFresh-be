import type { Models } from '../db/models.js';
import { conflict } from './errors.js';

const idOf = (scope: string, key: string) => `${scope}|${key}`;

/**
 * Run `fn` once per (scope, key) inside a withTx unit. A repeat returns the stored response.
 * A concurrent duplicate hits the unique _id, withTx re-runs, and the retry returns the stored response.
 */
export async function onceForKey<T>(db: Models, now: Date, scope: string, key: string, fn: () => Promise<T>): Promise<T> {
  const hit = await db.Idempotency.findById(idOf(scope, key)).lean();
  if (hit) return hit.response as T;
  const result = await fn();
  await db.Idempotency.create({ _id: idOf(scope, key), scope, key, response: result as object, createdAt: now });
  return result;
}

/**
 * Claim a key for an operation made of several units. Returns the stored response if the key already
 * completed, throws 409 if a request with the same key is still running, or { claimed: true }.
 */
export async function claimKey<T>(db: Models, now: Date, scope: string, key: string): Promise<{ claimed: true } | { claimed: false; response: T }> {
  try {
    await db.Idempotency.create({ _id: idOf(scope, key), scope, key, response: { __pending: true }, createdAt: now });
    return { claimed: true };
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
  }
  const row = await db.Idempotency.findById(idOf(scope, key)).lean();
  if ((row?.response as { __pending?: boolean } | null)?.__pending)
    throw conflict('A request with this idempotency key is still being processed', 'idempotency_in_progress');
  return { claimed: false, response: row!.response as T };
}

export async function completeKey(db: Models, scope: string, key: string, response: unknown) {
  await db.Idempotency.updateOne({ _id: idOf(scope, key) }, { $set: { response } });
}

export async function releaseKey(db: Models, scope: string, key: string) {
  await db.Idempotency.deleteOne({ _id: idOf(scope, key) });
}

/** Idempotency key from the header, falling back to the body field */
export function idemKey(headers: Record<string, unknown>, body: { idempotencyKey?: unknown } | undefined): string | null {
  const h = headers['idempotency-key'];
  const v = typeof h === 'string' && h.trim() ? h.trim() : typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  return v || null;
}
