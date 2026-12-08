import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { complaints, customers, orders } from '../../db/schema.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { onceForKey } from '../../lib/idempotency.js';
import { newId } from '../../lib/ids.js';
import { toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { writeAudit } from '../audit/service.js';
import { postEntry } from '../wallet/service.js';
import type { Complaint, ComplaintStatus } from '../../types/api.js';

type Row = typeof complaints.$inferSelect;
const toComplaint = (c: Row, customerName: string): Complaint => ({
  id: c.id,
  customerId: c.customerId,
  customerName,
  orderId: c.orderId,
  deliveryDate: c.deliveryDate,
  type: c.type as Complaint['type'],
  description: c.description,
  photoUrl: c.photoUrl,
  status: c.status as ComplaintStatus,
  refundAmount: c.refundAmount,
  resolutionNote: c.resolutionNote,
  createdAt: toIstIso(c.createdAt),
});

export async function listComplaints(ctx: Ctx, status?: string, customerId?: string): Promise<Complaint[]> {
  const where = [];
  if (status) where.push(eq(complaints.status, status));
  if (customerId) where.push(eq(complaints.customerId, customerId));
  const rows = await ctx.db
    .select({ c: complaints, name: customers.name })
    .from(complaints)
    .innerJoin(customers, eq(customers.id, complaints.customerId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(complaints.createdAt));
  return rows.map((r) => toComplaint(r.c, r.name));
}

const resolveSchema = z.object({
  action: z.enum(['resolve', 'refund']),
  note: z.string().trim().min(1, 'A note is required'),
  refundAmount: z.number().int().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

/** Resolve or refund to wallet. Idempotent on the key; a complaint can be closed only once. */
export async function resolveComplaint(ctx: Ctx, id: string, body: unknown, key: string | null, actor: Actor): Promise<Complaint> {
  const b = parse(resolveSchema, body);
  const idem = key ?? b.idempotencyKey;
  if (!idem) throw badRequest('Idempotency-Key header or idempotencyKey is required');
  return ctx.db.transaction(async (tx) =>
    onceForKey(tx, `complaint:${id}`, idem, async () => {
      const [c] = await tx.select().from(complaints).where(eq(complaints.id, id)).for('update');
      if (!c) throw notFound('Complaint');
      if (c.status !== 'open') throw conflict('Complaint is already closed', 'already_resolved');
      const now = ctx.clock.now();
      let refundAmount: number | null = null;
      if (b.action === 'refund') {
        if (!(b.refundAmount && b.refundAmount > 0)) throw badRequest('Refund amount must be more than 0');
        const [o] = await tx.select({ amount: orders.amount }).from(orders).where(eq(orders.id, c.orderId));
        if (o && b.refundAmount > o.amount) throw badRequest('Refund cannot be more than the order value');
        refundAmount = b.refundAmount;
        await postEntry(tx, {
          customerId: c.customerId,
          type: 'refund',
          amount: refundAmount,
          description: `Refund for complaint on ${c.deliveryDate}`,
          reason: b.note,
          createdBy: 'admin',
          idempotencyKey: `complaint-refund:${c.id}`,
          orderId: c.orderId,
          at: now,
        });
      }
      const status = b.action === 'refund' ? 'refunded' : 'resolved';
      const [row] = await tx
        .update(complaints)
        .set({ status, refundAmount, resolutionNote: b.note, resolvedAt: now })
        .where(eq(complaints.id, id))
        .returning();
      const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, c.customerId));
      await writeAudit(tx, now, actor, {
        action: b.action === 'refund' ? 'complaint.refund' : 'complaint.resolve',
        entity: { type: 'complaint', id, label: `${cust?.name ?? ''} · ${c.deliveryDate}` },
        summary: b.action === 'refund' ? `Refunded ₹${(refundAmount! / 100).toFixed(2)}: ${b.note}` : `Resolved: ${b.note}`,
        changes: [{ field: 'status', from: c.status, to: status }],
      });
      return toComplaint(row, cust?.name ?? '');
    }),
  );
}

const createSchema = z.object({
  orderId: z.string().min(1),
  type: z.enum(['spoilt', 'leaked', 'missed', 'other']),
  description: z.string().trim().min(1, 'Please describe the problem'),
  photoUrl: z.string().url().optional(),
});

/** Consumer raises a complaint about one of their orders */
export async function createComplaint(ctx: Ctx, customerId: string, body: unknown): Promise<Complaint> {
  const b = parse(createSchema, body);
  const [o] = await ctx.db.select().from(orders).where(and(eq(orders.id, b.orderId), eq(orders.customerId, customerId)));
  if (!o) throw notFound('Order');
  const [row] = await ctx.db
    .insert(complaints)
    .values({ id: newId(), customerId, orderId: o.id, deliveryDate: o.date, type: b.type, description: b.description, photoUrl: b.photoUrl ?? null, createdAt: ctx.clock.now() })
    .returning();
  const [cust] = await ctx.db.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId));
  return toComplaint(row, cust?.name ?? '');
}
