import { z } from 'zod';
import type { ProductDoc } from '../../db/models.js';
import { withTx } from '../../db/mongo.js';
import type { Actor, Ctx } from '../../context.js';
import { notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { diff, writeAudit } from '../audit/service.js';
import type { Product } from '../../types/api.js';

type Row = ProductDoc;
export const toProduct = (p: Row): Product => ({
  id: p._id,
  name: p.name,
  category: p.category as Product['category'],
  unit: p.unit,
  price: p.price,
  isActive: p.isActive,
  returnableBottle: p.returnableBottle,
  createdAt: toIstIso(p.createdAt),
});

const inputSchema = z.object({
  name: z.string().trim().min(1, 'Name and unit are required'),
  category: z.enum(['milk', 'curd', 'paneer', 'ghee', 'butter', 'other']),
  unit: z.string().trim().min(1, 'Name and unit are required'),
  price: z.number().int('Price must be in whole paise').positive('Price must be more than 0'),
  isActive: z.boolean(),
  returnableBottle: z.boolean(),
});

export async function listProducts(ctx: Ctx, onlyActive = false): Promise<Product[]> {
  const rows = await ctx.db.Product.find(onlyActive ? { isActive: true } : {}).sort({ createdAt: 1, name: 1, unit: 1 }).lean();
  return rows.map(toProduct);
}

export async function createProduct(ctx: Ctx, body: unknown, actor: Actor): Promise<Product> {
  const b = parse(inputSchema, body);
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const now = ctx.clock.now();
    const row = (await tx.Product.create({ _id: newId(), ...b, createdAt: now })).toObject();
    await writeAudit(tx, now, actor, {
      action: 'product.create',
      entity: { type: 'product', id: row._id, label: `${row.name} ${row.unit}` },
      summary: `Added ${row.name} ${row.unit} at ₹${(row.price / 100).toFixed(2)}`,
    });
    return toProduct(row);
  });
}

export async function updateProduct(ctx: Ctx, id: string, body: unknown, actor: Actor): Promise<Product> {
  const patch = parse(inputSchema.partial(), body ?? {});
  return withTx(ctx.mongo, async () => {
    const tx = ctx.db;
    const cur = await tx.Product.findById(id).lean();
    if (!cur) throw notFound('Product');
    const row = Object.keys(patch).length ? (await tx.Product.findOneAndUpdate({ _id: id }, { $set: patch }, { returnDocument: 'after' }).lean())! : cur;
    const changes = diff(cur as unknown as Record<string, unknown>, patch);
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'product.update',
      entity: { type: 'product', id, label: `${row.name} ${row.unit}` },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved product (no change)',
      changes,
    });
    return toProduct(row);
  });
}
