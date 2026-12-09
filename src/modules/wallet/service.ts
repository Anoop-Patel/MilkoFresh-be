import { z } from 'zod';
import type { Models, WalletEntryDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { writeAudit } from '../audit/service.js';
import type { WalletEntry, WalletEntryType } from '../../types/api.js';

type EntryRow = WalletEntryDoc;

export function toWalletEntry(r: EntryRow): WalletEntry {
  return {
    id: r._id,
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
 * Post one ledger entry and move the cached balance. Call inside withTx.
 *
 * The entry is inserted first: its unique idempotency key (and the one-charge-per-order index) is the
 * guard, so a second post with the same key never moves money. The balance then moves with an atomic
 * $inc (conditional on enough balance for debits), and the entry records the resulting balance.
 * Returns { created: false } with the existing entry when the key was already used.
 */
export async function postEntry(db: Models, input: PostEntryInput): Promise<{ entry: WalletEntry; created: boolean }> {
  const existing = await db.WalletEntry.findOne({ idempotencyKey: input.idempotencyKey }).lean();
  if (existing) return { entry: toWalletEntry(existing), created: false };
  const cust = await db.Customer.findById(input.customerId, { walletBalance: 1 }).lean();
  if (!cust) throw notFound('Customer');

  const id = newId();
  await db.WalletEntry.create({
    _id: id,
    customerId: input.customerId,
    type: input.type,
    amount: input.amount,
    balanceAfter: cust.walletBalance + input.amount,
    description: input.description,
    reason: input.reason ?? null,
    createdBy: input.createdBy,
    idempotencyKey: input.idempotencyKey,
    orderId: input.orderId ?? null,
    paymentId: input.paymentId ?? null,
    createdAt: input.at,
  });
  const guard = input.amount < 0 && !input.allowNegative ? { walletBalance: { $gte: -input.amount } } : {};
  const after = await db.Customer.findOneAndUpdate(
    { _id: input.customerId, ...guard },
    { $inc: { walletBalance: input.amount } },
    { returnDocument: 'after', projection: { walletBalance: 1 } },
  ).lean();
  if (!after) {
    await db.WalletEntry.deleteOne({ _id: id });
    throw badRequest('Debit is more than the wallet balance');
  }
  await db.WalletEntry.updateOne({ _id: id }, { $set: { balanceAfter: after.walletBalance } });
  const row = await db.WalletEntry.findById(id).lean();
  return { entry: toWalletEntry(row!), created: true };
}

export async function listEntries(db: Models, customerId: string): Promise<WalletEntry[]> {
  const rows = await db.WalletEntry.find({ customerId }).sort({ createdAt: -1, balanceAfter: -1 }).lean();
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
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const existing = await tx.WalletEntry.findOne({ idempotencyKey: ledgerKey }).lean();
    if (existing) {
      if (existing.customerId !== customerId) throw conflict('Idempotency key was used for another customer', 'idempotency_conflict');
      return toWalletEntry(existing);
    }
    const cust = await tx.Customer.findById(customerId, { name: 1 }).lean();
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
