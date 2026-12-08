import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { customers, walletEntries } from '../../db/schema.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { writeAudit } from '../audit/service.js';
import type { WalletEntry, WalletEntryType } from '../../types/api.js';

type EntryRow = typeof walletEntries.$inferSelect;

export function toWalletEntry(r: EntryRow): WalletEntry {
  return {
    id: r.id,
    customerId: r.customerId,
    type: r.type as WalletEntryType,
    amount: r.amount,
    balanceAfter: r.balanceAfter,
    description: r.description,
    ...(r.reason ? { reason: r.reason } : {}),
    createdBy: r.createdBy as WalletEntry['createdBy'],
    createdAt: toIstIso(r.createdAt),
  };
}

export interface PostEntryInput {
  customerId: string;
  type: WalletEntryType;
  /** positive = money in, negative = money out */
  amount: number;
  description: string;
  reason?: string | null;
  createdBy: WalletEntry['createdBy'];
  /** Unique across the ledger: the same key never posts twice */
  idempotencyKey: string;
  at: Date;
  orderId?: string | null;
  paymentId?: string | null;
  /** Debits that would take the balance below zero are refused unless this is set */
  allowNegative?: boolean;
}

/**
 * Post one ledger entry and move the cached balance in the same transaction.
 * The customer row is locked first (FOR UPDATE) so concurrent posts serialise; the unique
 * idempotency key is the final guarantee against double charges and double credits.
 * Returns { created: false } with the existing entry when the key was already used.
 */
export async function postEntry(tx: Db, input: PostEntryInput): Promise<{ entry: WalletEntry; created: boolean }> {
  const [cust] = await tx
    .select({ id: customers.id, balance: customers.walletBalance })
    .from(customers)
    .where(eq(customers.id, input.customerId))
    .for('update');
  if (!cust) throw notFound('Customer');

  const [existing] = await tx.select().from(walletEntries).where(eq(walletEntries.idempotencyKey, input.idempotencyKey));
  if (existing) return { entry: toWalletEntry(existing), created: false };

  const balanceAfter = cust.balance + input.amount;
  if (input.amount < 0 && balanceAfter < 0 && !input.allowNegative) throw badRequest('Debit is more than the wallet balance');

  const inserted = await tx
    .insert(walletEntries)
    .values({
      id: newId(),
      customerId: input.customerId,
      type: input.type,
      amount: input.amount,
      balanceAfter,
      description: input.description,
      reason: input.reason ?? null,
      createdBy: input.createdBy,
      idempotencyKey: input.idempotencyKey,
      orderId: input.orderId ?? null,
      paymentId: input.paymentId ?? null,
      createdAt: input.at,
    })
    .onConflictDoNothing({ target: walletEntries.idempotencyKey })
    .returning();
  if (!inserted.length) {
    const [again] = await tx.select().from(walletEntries).where(eq(walletEntries.idempotencyKey, input.idempotencyKey));
    return { entry: toWalletEntry(again), created: false };
  }
  await tx
    .update(customers)
    .set({ walletBalance: sql`${customers.walletBalance} + ${input.amount}` })
    .where(eq(customers.id, input.customerId));
  return { entry: toWalletEntry(inserted[0]), created: true };
}

export async function listEntries(db: Db, customerId: string): Promise<WalletEntry[]> {
  const rows = await db
    .select()
    .from(walletEntries)
    .where(eq(walletEntries.customerId, customerId))
    .orderBy(desc(walletEntries.createdAt), desc(walletEntries.balanceAfter));
  return rows.map(toWalletEntry);
}

const adjustSchema = z.object({
  direction: z.enum(['credit', 'debit']),
  amount: z.number().int().positive('Amount must be more than 0'),
  reason: z.string().trim().min(1, 'A reason is required'),
  idempotencyKey: z.string().trim().min(1).optional(),
});

/** Manual admin credit/debit. Idempotent on the client's key (header or body). */
export async function adjustWallet(ctx: Ctx, customerId: string, body: unknown, key: string | null, actor: Actor): Promise<WalletEntry> {
  const b = parse(adjustSchema, body);
  const idem = key ?? b.idempotencyKey;
  if (!idem) throw badRequest('Idempotency-Key header or idempotencyKey is required');
  const ledgerKey = `admin-adjust:${idem}`;
  return ctx.db.transaction(async (tx) => {
    const [existing] = await tx.select().from(walletEntries).where(eq(walletEntries.idempotencyKey, ledgerKey));
    if (existing) {
      if (existing.customerId !== customerId) throw conflict('Idempotency key was used for another customer', 'idempotency_conflict');
      return toWalletEntry(existing);
    }
    const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId));
    if (!cust) throw notFound('Customer');
    const now = ctx.clock.now();
    const { entry } = await postEntry(tx, {
      customerId,
      type: b.direction,
      amount: b.direction === 'credit' ? b.amount : -b.amount,
      description: b.direction === 'credit' ? 'Manual credit by admin' : 'Manual debit by admin',
      reason: b.reason,
      createdBy: 'admin',
      idempotencyKey: ledgerKey,
      at: now,
    });
    await writeAudit(tx, now, actor, {
      action: 'wallet.adjust',
      entity: { type: 'customer', id: customerId, label: cust.name },
      summary: `${b.direction === 'credit' ? 'Credited' : 'Debited'} ₹${(b.amount / 100).toFixed(2)}: ${b.reason}`,
      changes: [{ field: 'walletBalance', from: entry.balanceAfter - entry.amount, to: entry.balanceAfter }],
    });
    return entry;
  });
}
