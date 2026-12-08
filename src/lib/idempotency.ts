import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { idempotencyKeys } from '../db/schema.js';
import { conflict } from './errors.js';

/**
 * Run `fn` once per (scope, key). A repeat call returns the stored response instead of running again.
 * Must be called inside a transaction so the stored response commits together with the change.
 */
export async function onceForKey<T>(tx: Db, scope: string, key: string, fn: () => Promise<T>): Promise<T> {
  const [hit] = await tx
    .select({ response: idempotencyKeys.response })
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key)));
  if (hit) return hit.response as T;
  const result = await fn();
  await tx.insert(idempotencyKeys).values({ scope, key, response: result as object });
  return result;
}

/** Idempotency key from the header, falling back to the body field */
export function idemKey(headers: Record<string, unknown>, body: { idempotencyKey?: unknown } | undefined): string | null {
  const h = headers['idempotency-key'];
  const v = typeof h === 'string' && h.trim() ? h.trim() : typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  return v || null;
}

/**
 * Claim a key for a multi-step operation that cannot run in one transaction.
 * Returns { done: response } if the key already completed, throws 409 if another request with
 * the same key is still running, or { claimed: true } if this request owns the key now.
 */
export async function claimKey<T>(db: Db, scope: string, key: string): Promise<{ claimed: true } | { claimed: false; response: T }> {
  const ins = await db
    .insert(idempotencyKeys)
    .values({ scope, key, response: { __pending: true } })
    .onConflictDoNothing()
    .returning();
  if (ins.length) return { claimed: true };
  const [row] = await db
    .select({ response: idempotencyKeys.response })
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key)));
  if ((row?.response as { __pending?: boolean })?.__pending) {
    throw conflict('A request with this idempotency key is still being processed', 'idempotency_in_progress');
  }
  return { claimed: false, response: row.response as T };
}

export async function completeKey(db: Db, scope: string, key: string, response: unknown) {
  await db
    .update(idempotencyKeys)
    .set({ response: response as object })
    .where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key)));
}

export async function releaseKey(db: Db, scope: string, key: string) {
  await db.delete(idempotencyKeys).where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key)));
}
