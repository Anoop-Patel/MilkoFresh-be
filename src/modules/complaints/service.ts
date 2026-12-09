import { z } from 'zod';
import type { ComplaintDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
import type { Actor, Ctx } from '../../context.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { onceForKey } from '../../lib/idempotency.js';
import { newId } from '../../lib/ids.js';
import { toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { writeAudit } from '../audit/service.js';
import { postEntry } from '../wallet/service.js';
import type { Complaint, ComplaintStatus } from '../../types/api.js';

type Row = ComplaintDoc;
const toComplaint = (c: Row, customerName: string): Complaint => ({
  id: c._id,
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
  const filter: Record<string, unknown> = {};
  if (status) filter.status = status;
  if (customerId) filter.customerId = customerId;
  const rows = await ctx.db.Complaint.find(filter).sort({ createdAt: -1 }).lean();
  const names = await ctx.db.Customer.find({ _id: { $in: [...new Set(rows.map((r) => r.customerId))] } }, { name: 1 }).lean();
  return rows.map((r) => toComplaint(r, names.find((n) => n._id === r.customerId)?.name ?? ''));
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
  const now = ctx.clock.now();
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    return onceForKey(tx, now, `complaint:${id}`, idem, async () => {
      const c = await tx.Complaint.findById(id).lean();
      if (!c) throw notFound('Complaint');
      if (c.status !== 'open') throw conflict('Complaint is already closed', 'already_resolved');
      let refundAmount: number | null = null;
      if (b.action === 'refund') {
        if (!(b.refundAmount && b.refundAmount > 0)) throw badRequest('Refund amount must be more than 0');
        const o = await tx.Order.findById(c.orderId, { amount: 1 }).lean();
        if (o && b.refundAmount > o.amount) throw badRequest('Refund cannot be more than the order value');
        refundAmount = b.refundAmount;
        await postEntry(tx, {
          customerId: c.customerId,
          type: 'refund',
          amount: refundAmount,
          description: `Refund for complaint on ${c.deliveryDate}`,
          reason: b.note,
          createdBy: 'admin',
          idempotencyKey: `complaint-refund:${c._id}`,
          orderId: c.orderId,
          at: now,
        });
      }
      const status = b.action === 'refund' ? 'refunded' : 'resolved';
      // Conditional on still being open: a complaint is closed (and refunded) once
      const row = await tx.Complaint.findOneAndUpdate(
        { _id: id, status: 'open' },
        { $set: { status, refundAmount, resolutionNote: b.note, resolvedAt: now } },
        { returnDocument: 'after' },
      ).lean();
      if (!row) throw conflict('Complaint is already closed', 'already_resolved');
      const cust = await tx.Customer.findById(c.customerId, { name: 1 }).lean();
      await writeAudit(tx, now, actor, {
        action: b.action === 'refund' ? 'complaint.refund' : 'complaint.resolve',
        entity: { type: 'complaint', id, label: `${cust?.name ?? ''} · ${c.deliveryDate}` },
        summary: b.action === 'refund' ? `Refunded ₹${(refundAmount! / 100).toFixed(2)}: ${b.note}` : `Resolved: ${b.note}`,
        changes: [{ field: 'status', from: c.status, to: status }],
      });
      return toComplaint(row, cust?.name ?? '');
    });
  });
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
  const o = await ctx.db.Order.findOne({ _id: b.orderId, customerId }).lean();
  if (!o) throw notFound('Order');
  const row = (
    await ctx.db.Complaint.create({ _id: newId(), customerId, orderId: o._id, deliveryDate: o.date, type: b.type, description: b.description, photoUrl: b.photoUrl ?? null, createdAt: ctx.clock.now() })
  ).toObject();
  const cust = await ctx.db.Customer.findById(customerId, { name: 1 }).lean();
  return toComplaint(row, cust?.name ?? '');
}
